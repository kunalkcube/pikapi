import type { SensitivityLevel } from '@pikapi/core';

export const LIVE_CALL_ALLOWED_SENSITIVITIES: readonly SensitivityLevel[] = [
  'public_team',
  'internal_only',
];

const LIVE_CALL_ALLOWED_SET: ReadonlySet<string> = new Set(LIVE_CALL_ALLOWED_SENSITIVITIES);

export const RESTRICTED_SENSITIVITY: SensitivityLevel = 'restricted';

const MAX_REGEX_PATTERN_LENGTH = 256;
const ALLOWED_USER_REGEX_FLAGS = new Set(['i', 'm', 's', 'u']);
const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF\u00AD]/g;

export interface CompiledDiscloseRule {
  rule: string;
  regex: RegExp;
}

export interface RedactionResult {
  redactedText: string;
  matchedRules: string[];
  wasRedacted: boolean;
}

export interface ChunkLike {
  id: string;
  sensitivity: SensitivityLevel;
  content: string;
}

export interface FilteredChunksResult<T extends ChunkLike> {
  chunks: T[];
  droppedRestrictedCount: number;
  matchedRules: string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeForMatching(text: string): string {
  return text.normalize('NFKC').replace(ZERO_WIDTH_REGEX, '');
}

/**
 * Static ReDoS safety check for user-provided /pattern/flags rules.
 * Rejects nested quantifiers (e.g. `(a+)+`, `(a*)*`, `(a?)+`, `([a-z]+){2,}`),
 * quantified alternations with unbounded/repeating branches, backreferences,
 * and overly long patterns.
 */
export function isPotentiallyUnsafeRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return true;
  }

  // Reject backreferences (\1 .. \9) which can trigger exponential backtracking
  if (/\\[1-9]/.test(pattern)) {
    return true;
  }

  // Track group frames to detect quantifiers nested inside quantified groups
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let escaped = false;

  const isQuantifierStart = (idx: number): boolean => {
    const ch = pattern[idx];
    return ch === '+' || ch === '*' || ch === '{';
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }

    if (ch === '(') {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }

    if (ch === '|') {
      const top = groupStack[groupStack.length - 1];
      if (top) {
        top.hasAlternation = true;
      }
      continue;
    }

    if (ch === ')') {
      const popped = groupStack.pop();
      const followedByQuantifier = isQuantifierStart(i + 1);
      if (popped && followedByQuantifier) {
        // Nested quantifier inside a quantified group, e.g. (a+)+, (a?)+, or (a|ab)+
        if (popped.hasQuantifier || popped.hasAlternation) {
          return true;
        }
      }
      // Propagate quantifier presence to enclosing group
      const parent = groupStack[groupStack.length - 1];
      if (parent && (popped?.hasQuantifier || followedByQuantifier)) {
        parent.hasQuantifier = true;
      }
      continue;
    }

    if (ch === '+' || ch === '*' || ch === '{') {
      // Consecutive quantifiers like a++ or a**
      const prev = pattern[i - 1];
      if (prev === '+' || prev === '*') {
        return true;
      }
      // Mark all currently open groups as containing a quantifier
      for (const frame of groupStack) {
        frame.hasQuantifier = true;
      }
      continue;
    }

    if (ch === '?') {
      // Treat `?` as an optional quantifier unless it introduces a group (`(?:`, `(?=`, etc.)
      // or acts as a lazy modifier on an immediately preceding quantifier (`+?`, `*?`, `??`, `}?`)
      const prev = pattern[i - 1];
      if (prev && prev !== '(' && prev !== '+' && prev !== '*' && prev !== '?' && prev !== '}') {
        for (const frame of groupStack) {
          frame.hasQuantifier = true;
        }
      }
    }
  }

  // Reject multiple adjacent wildcard quantifiers like `.*.*` or `.+.+`
  if (/\.[*+]\??[^)]*\.[*+]/.test(pattern)) {
    return true;
  }

  return false;
}

function compileLiteralRule(rawRule: string, trimmed: string): CompiledDiscloseRule {
  const normalized = normalizeForMatching(trimmed);
  const escaped = escapeRegExp(normalized).replace(/\s+/g, '\\s+');
  const startsWithWord = /^[\p{L}\p{N}_]/u.test(normalized);
  const endsWithWord = /[\p{L}\p{N}_]$/u.test(normalized);
  const prefix = startsWithWord ? '(?<![\\p{L}\\p{N}_])' : '';
  const suffix = endsWithWord ? '(?![\\p{L}\\p{N}_])' : '';
  return {
    rule: rawRule,
    regex: new RegExp(`${prefix}${escaped}${suffix}`, 'giu'),
  };
}

function compileSingleRule(rawRule: string): { compiled: CompiledDiscloseRule; isLiteral: boolean; sortLen: number } | null {
  const trimmed = rawRule.trim();
  if (trimmed.length === 0) return null;

  // Support explicit regex syntax: /pattern/flags
  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/');
    const pattern = trimmed.slice(1, lastSlash);
    const rawFlags = trimmed.slice(lastSlash + 1);

    if (!isPotentiallyUnsafeRegex(pattern)) {
      const sanitizedFlagSet = new Set<string>(['g', 'i']);
      let hasInvalidFlag = false;
      for (const flag of rawFlags) {
        if (flag === 'g' || flag === 'i') continue;
        if (ALLOWED_USER_REGEX_FLAGS.has(flag)) {
          sanitizedFlagSet.add(flag);
        } else {
          hasInvalidFlag = true;
          break;
        }
      }

      if (!hasInvalidFlag) {
        try {
          const regex = new RegExp(pattern, [...sanitizedFlagSet].join(''));
          // Guard against zero-length matches (e.g., /.*/ or /^/) that corrupt entire strings
          regex.lastIndex = 0;
          if (!regex.test('')) {
            return {
              compiled: { rule: rawRule, regex },
              isLiteral: false,
              sortLen: pattern.length,
            };
          }
        } catch {
          // Fall through to escaped literal if invalid regex
        }
      }
    }
  }

  const literal = compileLiteralRule(rawRule, trimmed);
  return {
    compiled: literal,
    isLiteral: true,
    sortLen: normalizeForMatching(trimmed).length,
  };
}

export class SensitivityFirewall {
  private readonly redactionPlaceholder: string;

  constructor(options: { redactionPlaceholder?: string } = {}) {
    this.redactionPlaceholder = options.redactionPlaceholder ?? '[REDACTED]';
  }

  resolveAllowedSensitivities(
    requested?: readonly SensitivityLevel[],
    options: { liveCall?: boolean } = {},
  ): SensitivityLevel[] {
    const liveCall = options.liveCall ?? true;
    const base =
      requested && requested.length > 0 ? [...requested] : [...LIVE_CALL_ALLOWED_SENSITIVITIES];

    const filtered = liveCall
      ? base.filter((level) => LIVE_CALL_ALLOWED_SET.has(level))
      : base;
    if (filtered.length === 0 && liveCall) {
      return [...LIVE_CALL_ALLOWED_SENSITIVITIES];
    }
    return [...new Set(filtered)];
  }

  compileNeverDiscloseRules(rules: readonly string[]): CompiledDiscloseRule[] {
    const seen = new Set<string>();
    const entries: Array<{ compiled: CompiledDiscloseRule; isLiteral: boolean; sortLen: number }> = [];

    for (const rule of rules) {
      if (typeof rule !== 'string') continue;
      const key = rule.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const entry = compileSingleRule(rule);
      if (entry) {
        entries.push(entry);
      }
    }

    // Sort longest literal rules first so "Project Falcon" redacts before "Project"
    entries.sort((a, b) => {
      if (a.isLiteral && b.isLiteral) {
        return b.sortLen - a.sortLen;
      }
      return 0;
    });

    return entries.map((e) => e.compiled);
  }

  redactText(text: string, neverDiscloseRules: readonly string[]): RedactionResult {
    if (!text || neverDiscloseRules.length === 0) {
      return {
        redactedText: text,
        matchedRules: [],
        wasRedacted: false,
      };
    }

    const compiled = this.compileNeverDiscloseRules(neverDiscloseRules);
    if (compiled.length === 0) {
      return {
        redactedText: text,
        matchedRules: [],
        wasRedacted: false,
      };
    }

    const normalized = normalizeForMatching(text);
    let current = normalized;
    const matchedRules: string[] = [];

    for (const entry of compiled) {
      entry.regex.lastIndex = 0;
      if (entry.regex.test(current)) {
        matchedRules.push(entry.rule);
        entry.regex.lastIndex = 0;
        current = current.replace(entry.regex, this.redactionPlaceholder);
      }
    }

    if (matchedRules.length === 0) {
      return {
        redactedText: text,
        matchedRules: [],
        wasRedacted: false,
      };
    }

    return {
      redactedText: current,
      matchedRules,
      wasRedacted: true,
    };
  }

  filterAndRedactChunks<T extends ChunkLike>(
    chunks: readonly T[],
    neverDiscloseRules: readonly string[] = [],
    options: { liveCall?: boolean } = {},
  ): FilteredChunksResult<T> {
    const liveCall = options.liveCall ?? true;
    const allowedChunks: T[] = [];
    let droppedRestrictedCount = 0;
    const matchedRulesSet = new Set<string>();

    for (const chunk of chunks) {
      // Fail-closed during live calls: drop restricted AND any unrecognized sensitivity value
      if (liveCall && !LIVE_CALL_ALLOWED_SET.has(chunk.sensitivity)) {
        droppedRestrictedCount++;
        continue;
      }

      const redaction = this.redactText(chunk.content, neverDiscloseRules);
      for (const rule of redaction.matchedRules) {
        matchedRulesSet.add(rule);
      }

      allowedChunks.push(
        redaction.wasRedacted
          ? {
              ...chunk,
              content: redaction.redactedText,
            }
          : chunk,
      );
    }

    return {
      chunks: allowedChunks,
      droppedRestrictedCount,
      matchedRules: [...matchedRulesSet],
    };
  }
}
