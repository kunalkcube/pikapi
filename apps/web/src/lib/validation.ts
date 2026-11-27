export type MeetUrlValidationResult =
  | { ok: true; normalizedUrl: string; code: string }
  | { ok: false; error: string };

/**
 * Validates a Google Meet URL matching the backend `parseGoogleMeetUrl` contract:
 * must use https://, hostname meet.google.com, and a non-empty meeting code path segment (>= 3 chars).
 */
export function validateGoogleMeetUrl(rawUrl: string): MeetUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Please enter a Google Meet URL.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: 'Enter a valid Google Meet URL (e.g., https://meet.google.com/abc-defg-hij).',
    };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Google Meet URL must start with https://' };
  }

  if (parsed.hostname.toLowerCase() !== 'meet.google.com') {
    return {
      ok: false,
      error: 'URL must be a Google Meet link on meet.google.com.',
    };
  }

  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const code = segments[0];
  if (!code || code.length < 3) {
    return {
      ok: false,
      error: 'Include the meeting room code (e.g., https://meet.google.com/abc-defg-hij).',
    };
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    code,
  };
}

/**
 * Ensures an external link URL uses http: or https: to prevent javascript: or data: URI injection.
 */
export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Sanitizes a post-login return path so it can only navigate to an internal relative route
 * and never triggers open redirects or /login redirect loops.
 */
export function sanitizeReturnPath(rawNext: string | null | undefined): string {
  if (!rawNext) return '/';
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return '/';
  }
  if (trimmed === '/login' || trimmed.startsWith('/login?') || trimmed.startsWith('/login/')) {
    return '/';
  }
  return trimmed;
}

export function formatSafeTime(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString();
}

export function formatSafeDateTime(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString();
}
