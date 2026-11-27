import { createHash } from 'node:crypto';

export interface ChunkTextOptions {
  maxChars?: number;
  overlapChars?: number;
  maxChunks?: number;
}

export interface TextChunk {
  chunkIndex: number;
  content: string;
  contentHash: string;
}

export const DEFAULT_MAX_CHUNKS = 500;

export function sha256ContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function adjustSurrogateBoundary(text: string, index: number, direction: 'backward' | 'forward'): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  const prev = text.charCodeAt(index - 1);
  if (isLowSurrogate(code) && isHighSurrogate(prev)) {
    return direction === 'backward' ? index - 1 : index + 1;
  }
  return index;
}

function findSplitPoint(text: string, start: number, maxEnd: number): number {
  const window = text.slice(start, maxEnd);
  const minPreferred = Math.max(1, Math.floor(window.length * 0.4));

  // 1. Prefer paragraph boundary
  const paraBreak = window.lastIndexOf('\n\n');
  if (paraBreak >= minPreferred) {
    return start + paraBreak;
  }

  // 2. Prefer newline boundary
  const lineBreak = window.lastIndexOf('\n');
  if (lineBreak >= minPreferred) {
    return start + lineBreak;
  }

  // 3. Prefer sentence boundary
  for (let i = window.length - 1; i >= minPreferred; i--) {
    const ch = window[i];
    const next = window[i + 1];
    if ((ch === '.' || ch === '!' || ch === '?') && (next === undefined || /\s/.test(next))) {
      return start + i + 1;
    }
  }

  // 4. Prefer whitespace boundary
  const spaceBreak = window.lastIndexOf(' ');
  if (spaceBreak >= minPreferred) {
    return start + spaceBreak;
  }

  // 5. Fallback hard cut at maxEnd without splitting a UTF-16 surrogate pair
  return adjustSurrogateBoundary(text, maxEnd, 'backward');
}

export function chunkText(text: string, options: ChunkTextOptions = {}): TextChunk[] {
  if (typeof text !== 'string') {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    return [];
  }

  const rawMaxChars =
    typeof options.maxChars === 'number' && Number.isFinite(options.maxChars)
      ? options.maxChars
      : 1200;
  const maxChars = Math.max(50, Math.floor(rawMaxChars));

  const rawOverlapInput =
    typeof options.overlapChars === 'number' && Number.isFinite(options.overlapChars)
      ? options.overlapChars
      : 150;
  const rawOverlap = Math.max(0, Math.floor(rawOverlapInput));
  const overlapChars = Math.min(rawOverlap, Math.floor(maxChars / 2));

  const rawMaxChunks =
    typeof options.maxChunks === 'number' && Number.isFinite(options.maxChunks)
      ? options.maxChunks
      : DEFAULT_MAX_CHUNKS;
  const maxChunks = Math.max(1, Math.floor(rawMaxChunks));

  if (normalized.length <= maxChars) {
    return [
      {
        chunkIndex: 0,
        content: normalized,
        contentHash: sha256ContentHash(normalized),
      },
    ];
  }

  const chunks: TextChunk[] = [];
  let cursor = 0;
  let chunkIndex = 0;

  while (cursor < normalized.length && chunks.length < maxChunks) {
    // Skip leading whitespace for the next chunk start
    while (cursor < normalized.length && /\s/.test(normalized[cursor] ?? '')) {
      cursor++;
    }
    if (cursor >= normalized.length) break;

    const maxEnd = Math.min(normalized.length, cursor + maxChars);
    let splitEnd =
      maxEnd >= normalized.length ? normalized.length : findSplitPoint(normalized, cursor, maxEnd);
    if (splitEnd <= cursor) {
      splitEnd = Math.min(normalized.length, cursor + maxChars);
    }
    splitEnd = adjustSurrogateBoundary(normalized, splitEnd, 'forward');

    const content = normalized.slice(cursor, splitEnd).trim();
    if (content.length > 0) {
      chunks.push({
        chunkIndex,
        content,
        contentHash: sha256ContentHash(content),
      });
      chunkIndex++;
    }

    if (splitEnd >= normalized.length) {
      break;
    }

    const rawNext = Math.max(cursor + 1, splitEnd - overlapChars);
    cursor = adjustSurrogateBoundary(normalized, rawNext, 'forward');
  }

  return chunks;
}
