const ABBREVIATIONS = new Set([
  'dr.',
  'mr.',
  'mrs.',
  'ms.',
  'prof.',
  'sr.',
  'jr.',
  'st.',
  'vs.',
  'etc.',
  'e.g.',
  'i.e.',
  'approx.',
  'inc.',
  'ltd.',
  'co.',
  'corp.',
  'dept.',
  'est.',
  'fig.',
  'no.',
  'vol.',
  'ch.',
  'pp.',
  'ed.',
  'al.',
  'ref.',
  'misc.',
  'min.',
  'max.',
  'sec.',
  'hr.',
  'ft.',
  'lb.',
  'oz.',
  'mt.',
  'gov.',
  'sen.',
  'rep.',
  'pres.',
  'gen.',
  'col.',
  'capt.',
  'lt.',
  'sgt.',
  'rev.',
  'hon.',
  'a.m.',
  'p.m.',
  'u.s.',
  'u.k.',
  'ph.d.',
  'm.d.',
  'b.a.',
  'm.a.',
  'jan.',
  'feb.',
  'mar.',
  'apr.',
  'jun.',
  'jul.',
  'aug.',
  'sep.',
  'sept.',
  'oct.',
  'nov.',
  'dec.',
]);

const CLOSING_PUNCTUATION = new Set(['"', "'", ')', ']', '”', '’']);

function isBoundaryProtected(textUpToPunctuation: string): boolean {
  const trimmed = textUpToPunctuation.trimEnd();
  if (trimmed.length === 0) return true;

  // Avoid splitting on ellipsis ("...")
  if (trimmed.endsWith('..')) {
    return true;
  }

  // Extract trailing token before whitespace
  const lastSpaceIdx = Math.max(
    trimmed.lastIndexOf(' '),
    trimmed.lastIndexOf('\n'),
    trimmed.lastIndexOf('\t'),
  );
  const rawLastToken = trimmed.slice(lastSpaceIdx + 1).toLowerCase();
  // Strip leading opening quotes/parens/brackets so "(Dr." or "\"e.g." still matches
  const lastToken = rawLastToken.replace(/^[\s"'([“‘]+/, '');

  if (ABBREVIATIONS.has(lastToken)) {
    return true;
  }

  // Single-letter initials or dotted acronyms like "A.", "J.R.", "U.S.A."
  if (/^(?:[a-z]\.){1,4}$/i.test(lastToken)) {
    return true;
  }

  // Numbered list prefix like "1." or "2." at start of buffer or start of a new line
  if (/^\d+\.$/.test(lastToken) && (lastSpaceIdx === -1 || trimmed[lastSpaceIdx] === '\n')) {
    return true;
  }

  return false;
}

/**
 * Incrementally buffers streaming tokens and emits complete spoken sentences
 * on clean sentence boundaries (`.`, `!`, `?` followed by whitespace or stream end)
 * without splitting on decimals, abbreviations, URLs, or ellipses.
 */
export class SentenceStreamBuffer {
  private buffer = '';

  push(token: string): string[] {
    if (!token) return [];
    this.buffer += token;
    return this.drainCompletedSentences();
  }

  flush(): string[] {
    const remaining = this.buffer.trim();
    this.buffer = '';
    return remaining.length > 0 ? [remaining] : [];
  }

  private drainCompletedSentences(): string[] {
    const sentences: string[] = [];

    // Scan for [.!?] followed by at least one whitespace character
    let searchFrom = 0;
    while (searchFrom < this.buffer.length) {
      const char = this.buffer[searchFrom];
      if (char === '.' || char === '!' || char === '?') {
        // Consume consecutive closing quotes/parens/brackets if any, e.g., `." ` or `?) `
        let endIdx = searchFrom;
        while (
          endIdx + 1 < this.buffer.length &&
          CLOSING_PUNCTUATION.has(this.buffer[endIdx + 1] ?? '')
        ) {
          endIdx++;
        }

        const nextChar = this.buffer[endIdx + 1];
        // Decimal / version check: digit before '.' and digit after '.' (e.g., 3.14, v2.1)
        if (
          char === '.' &&
          searchFrom > 0 &&
          /\d/.test(this.buffer[searchFrom - 1] ?? '') &&
          /\d/.test(this.buffer[searchFrom + 1] ?? '')
        ) {
          searchFrom++;
          continue;
        }

        // URL / domain / ellipsis check: only split when followed immediately by whitespace
        if (nextChar !== undefined && /\s/.test(nextChar)) {
          const candidate = this.buffer.slice(0, endIdx + 1);
          const upToPunct = this.buffer.slice(0, searchFrom + 1);
          if (!isBoundaryProtected(upToPunct)) {
            const cleaned = candidate.trim();
            if (cleaned.length > 0) {
              sentences.push(cleaned);
            }
            // Advance past punctuation and trailing whitespace
            let wsEnd = endIdx + 1;
            while (wsEnd < this.buffer.length && /\s/.test(this.buffer[wsEnd] ?? '')) {
              wsEnd++;
            }
            this.buffer = this.buffer.slice(wsEnd);
            searchFrom = 0;
            continue;
          }
        }
      }
      searchFrom++;
    }

    return sentences;
  }
}

export function splitIntoSentences(text: string): string[] {
  const splitter = new SentenceStreamBuffer();
  const parts = splitter.push(text);
  return [...parts, ...splitter.flush()];
}
