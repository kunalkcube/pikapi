export const PCM_SAMPLE_RATE = 16000;
export const PCM_CHANNELS = 1;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_FRAME_DURATION_MS = 20;
export const PCM_FRAME_BYTES =
  (PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE * PCM_FRAME_DURATION_MS) / 1000;

const INT16_MIN = -32768;
const INT16_MAX = 32767;

function clampInt16(value: number): number {
  const rounded = Math.round(value);
  if (rounded < INT16_MIN) return INT16_MIN;
  if (rounded > INT16_MAX) return INT16_MAX;
  return rounded;
}

/**
 * Reads the last signed 16-bit LE sample in a PCM buffer (0 if fewer than 2 bytes).
 */
export function readLastSamplePcm16(frame: Buffer): number {
  const alignedBytes = frame.length - (frame.length % PCM_BYTES_PER_SAMPLE);
  if (alignedBytes < PCM_BYTES_PER_SAMPLE) {
    return 0;
  }
  return frame.readInt16LE(alignedBytes - PCM_BYTES_PER_SAMPLE);
}

/**
 * Applies a short linear fade-out to the final non-zero region of a mono s16le PCM frame
 * so transitions into silence never produce audible DC step clicks/pops.
 * Returns a new Buffer without mutating the input.
 */
export function applyLinearFadeOutPcm16(frame: Buffer, fadeSamples = 80): Buffer {
  const out = Buffer.from(frame);
  const totalSamples = Math.floor(out.length / PCM_BYTES_PER_SAMPLE);
  if (totalSamples === 0 || fadeSamples <= 0) {
    return out;
  }

  // Locate last non-zero sample so zero-padded final frames fade out their actual audio tail
  let lastNonZeroIdx = totalSamples - 1;
  while (lastNonZeroIdx >= 0 && out.readInt16LE(lastNonZeroIdx * PCM_BYTES_PER_SAMPLE) === 0) {
    lastNonZeroIdx -= 1;
  }
  if (lastNonZeroIdx < 0) {
    return out;
  }

  const count = Math.min(Math.floor(fadeSamples), lastNonZeroIdx + 1);
  if (count <= 0) {
    return out;
  }

  const startIdx = lastNonZeroIdx - count + 1;
  for (let i = 0; i < count; i += 1) {
    const sampleIdx = startIdx + i;
    const sample = out.readInt16LE(sampleIdx * PCM_BYTES_PER_SAMPLE);
    // Linear ramp reaching 0 at the final non-zero sample
    const gain = count === 1 ? 0 : (count - 1 - i) / count;
    out.writeInt16LE(clampInt16(sample * gain), sampleIdx * PCM_BYTES_PER_SAMPLE);
  }

  return out;
}

/**
 * Generates a single s16le PCM frame ramping linearly from `lastSample` to 0 over
 * `fadeSamples` samples (followed by zeros), preventing audible pops on abrupt barge-in.
 */
export function createFadeOutTailFrame(
  lastSample: number,
  fadeSamples = 80,
  frameBytes = PCM_FRAME_BYTES,
): Buffer {
  const out = Buffer.alloc(frameBytes, 0);
  if (lastSample === 0 || fadeSamples <= 0) {
    return out;
  }
  const maxSamples = Math.floor(frameBytes / PCM_BYTES_PER_SAMPLE);
  const count = Math.min(Math.floor(fadeSamples), maxSamples);
  for (let i = 0; i < count; i += 1) {
    const gain = (count - 1 - i) / count;
    out.writeInt16LE(clampInt16(lastSample * gain), i * PCM_BYTES_PER_SAMPLE);
  }
  return out;
}

/**
 * Resamples mono signed 16-bit little-endian PCM using linear interpolation.
 * Pure in-memory operation; zero disk I/O.
 */
export function resamplePcm16(input: Buffer, fromSampleRate: number, toSampleRate: number): Buffer {
  if (fromSampleRate <= 0 || !Number.isFinite(fromSampleRate)) {
    throw new RangeError(`Invalid fromSampleRate: ${fromSampleRate}`);
  }
  if (toSampleRate <= 0 || !Number.isFinite(toSampleRate)) {
    throw new RangeError(`Invalid toSampleRate: ${toSampleRate}`);
  }

  const alignedBytes = input.length - (input.length % PCM_BYTES_PER_SAMPLE);
  if (alignedBytes <= 0) {
    return Buffer.alloc(0);
  }

  if (fromSampleRate === toSampleRate) {
    return input.subarray(0, alignedBytes);
  }

  const inputSamples = alignedBytes / PCM_BYTES_PER_SAMPLE;
  const outputSamples = Math.max(1, Math.round((inputSamples * toSampleRate) / fromSampleRate));
  const output = Buffer.allocUnsafe(outputSamples * PCM_BYTES_PER_SAMPLE);

  const ratio = fromSampleRate / toSampleRate;

  for (let i = 0; i < outputSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(Math.floor(srcPos), inputSamples - 1);
    const idx1 = Math.min(idx0 + 1, inputSamples - 1);
    const frac = srcPos - idx0;

    const s0 = input.readInt16LE(idx0 * PCM_BYTES_PER_SAMPLE);
    const s1 = input.readInt16LE(idx1 * PCM_BYTES_PER_SAMPLE);
    const interpolated = s0 + (s1 - s0) * frac;
    output.writeInt16LE(clampInt16(interpolated), i * PCM_BYTES_PER_SAMPLE);
  }

  return output;
}

/**
 * Stateful framer that turns arbitrary PCM chunks into fixed-size 20ms (640-byte) frames.
 */
export class PcmFramer {
  private readonly frameBytes: number;
  private remainder: Buffer = Buffer.alloc(0);

  constructor(frameBytes = PCM_FRAME_BYTES) {
    if (frameBytes <= 0 || frameBytes % PCM_BYTES_PER_SAMPLE !== 0) {
      throw new RangeError(`Invalid frameBytes: ${frameBytes}`);
    }
    this.frameBytes = frameBytes;
  }

  public get pendingBytes(): number {
    return this.remainder.length;
  }

  public push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) {
      return [];
    }

    const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    const frames: Buffer[] = [];
    let offset = 0;

    while (offset + this.frameBytes <= combined.length) {
      frames.push(Buffer.from(combined.subarray(offset, offset + this.frameBytes)));
      offset += this.frameBytes;
    }

    const leftover = combined.length - offset;
    this.remainder = leftover > 0 ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    return frames;
  }

  public flush(padFinal = true): Buffer | null {
    if (this.remainder.length === 0) {
      return null;
    }

    if (!padFinal) {
      const out = this.remainder;
      this.remainder = Buffer.alloc(0);
      return out;
    }

    const padded = Buffer.alloc(this.frameBytes, 0);
    this.remainder.copy(padded, 0, 0, Math.min(this.remainder.length, this.frameBytes));
    this.remainder = Buffer.alloc(0);
    return padded;
  }

  public reset(): void {
    this.remainder = Buffer.alloc(0);
  }
}

export function chunkPcmFrames(
  pcm: Buffer,
  frameBytes = PCM_FRAME_BYTES,
  padFinal = true,
): Buffer[] {
  const framer = new PcmFramer(frameBytes);
  const frames = framer.push(pcm);
  const finalFrame = framer.flush(padFinal);
  if (finalFrame) {
    frames.push(finalFrame);
  }
  return frames;
}
