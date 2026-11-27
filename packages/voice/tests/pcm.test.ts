import { describe, expect, it } from 'vitest';
import { PCM_FRAME_BYTES, PcmFramer, chunkPcmFrames, resamplePcm16 } from '../src/pcm.js';

describe('resamplePcm16', () => {
  it('resamples 24kHz mono s16le PCM to 16kHz with accurate sample count and linear interpolation', () => {
    // 24 samples at 24kHz (1ms) -> 16 samples at 16kHz (1ms)
    // Linear ramp: sample[i] = i * 1000
    const inputSamples = 24;
    const input = Buffer.allocUnsafe(inputSamples * 2);
    for (let i = 0; i < inputSamples; i++) {
      input.writeInt16LE(i * 1000, i * 2);
    }

    const output = resamplePcm16(input, 24000, 16000);
    expect(output.length).toBe(16 * 2);

    // At output index i, srcPos = i * 1.5
    // i=0 -> 0 -> 0
    // i=1 -> 1.5 -> (1000 + 2000)/2 = 1500
    // i=2 -> 3.0 -> 3000
    // i=3 -> 4.5 -> 4500
    expect(output.readInt16LE(0 * 2)).toBe(0);
    expect(output.readInt16LE(1 * 2)).toBe(1500);
    expect(output.readInt16LE(2 * 2)).toBe(3000);
    expect(output.readInt16LE(3 * 2)).toBe(4500);
    expect(output.readInt16LE(15 * 2)).toBe(22500);
  });

  it('preserves a 1-second 24kHz buffer length as 32000 bytes at 16kHz', () => {
    const input = Buffer.alloc(24000 * 2, 0);
    for (let i = 0; i < 24000; i++) {
      input.writeInt16LE(1234, i * 2);
    }
    const output = resamplePcm16(input, 24000, 16000);
    expect(output.length).toBe(16000 * 2);
    expect(output.readInt16LE(0)).toBe(1234);
    expect(output.readInt16LE(15999 * 2)).toBe(1234);
  });

  it('passes through 16kHz unchanged (aligned to 2-byte samples)', () => {
    const input = Buffer.from([1, 0, 2, 0, 3, 0, 99]);
    const output = resamplePcm16(input, 16000, 16000);
    expect(output.length).toBe(6);
    expect(output.readInt16LE(0)).toBe(1);
    expect(output.readInt16LE(2)).toBe(2);
    expect(output.readInt16LE(4)).toBe(3);
  });

  it('returns empty buffer for <2 bytes and throws on invalid sample rates', () => {
    expect(resamplePcm16(Buffer.alloc(0), 24000, 16000).length).toBe(0);
    expect(resamplePcm16(Buffer.from([0x01]), 24000, 16000).length).toBe(0);
    expect(() => resamplePcm16(Buffer.alloc(4), 0, 16000)).toThrow(RangeError);
    expect(() => resamplePcm16(Buffer.alloc(4), 24000, -1)).toThrow(RangeError);
  });
});

describe('PcmFramer and chunkPcmFrames', () => {
  it('chunks arbitrary byte boundaries into fixed 640-byte 20ms frames and zero-pads the final partial frame', () => {
    const totalBytes = 640 * 2 + 100; // 1380 bytes -> 3 frames (640, 640, 640 padded)
    const raw = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      raw[i] = (i % 200) + 1;
    }

    const framer = new PcmFramer(PCM_FRAME_BYTES);
    const frames1 = framer.push(raw.subarray(0, 500));
    expect(frames1).toHaveLength(0);
    expect(framer.pendingBytes).toBe(500);

    const frames2 = framer.push(raw.subarray(500, 1300));
    expect(frames2).toHaveLength(2);
    expect(frames2[0]!.length).toBe(640);
    expect(frames2[1]!.length).toBe(640);
    expect(framer.pendingBytes).toBe(20);

    const frames3 = framer.push(raw.subarray(1300));
    expect(frames3).toHaveLength(0);
    expect(framer.pendingBytes).toBe(100);

    const tail = framer.flush(true);
    expect(tail).not.toBeNull();
    expect(tail!.length).toBe(640);
    expect(tail!.subarray(0, 100)).toEqual(raw.subarray(1280, 1380));
    expect(tail!.subarray(100).every((b) => b === 0)).toBe(true);
    expect(framer.pendingBytes).toBe(0);
  });

  it('supports chunkPcmFrames and reset()', () => {
    const buf = Buffer.alloc(700, 0x2a);
    const frames = chunkPcmFrames(buf);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.length).toBe(640);
    expect(frames[1]!.length).toBe(640);
    expect(frames[1]!.subarray(0, 60).every((b) => b === 0x2a)).toBe(true);
    expect(frames[1]!.subarray(60).every((b) => b === 0)).toBe(true);

    const framer = new PcmFramer();
    framer.push(Buffer.alloc(100, 1));
    expect(framer.pendingBytes).toBe(100);
    framer.reset();
    expect(framer.pendingBytes).toBe(0);
    expect(framer.flush()).toBeNull();
  });
});
