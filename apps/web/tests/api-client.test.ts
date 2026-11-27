import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  PikapiApiClient,
  readCsrfCookie,
} from '@/lib/api-client';
import {
  isSafeHttpUrl,
  sanitizeReturnPath,
  validateGoogleMeetUrl,
} from '@/lib/validation';

describe('readCsrfCookie', () => {
  it('extracts pikapi_csrf from cookie header string', () => {
    expect(readCsrfCookie('foo=bar; pikapi_csrf=abc123def; baz=1')).toBe('abc123def');
    expect(readCsrfCookie('pikapi_csrf=token%2Bwith%3Dchars')).toBe('token+with=chars');
    expect(readCsrfCookie('other=value')).toBeNull();
  });
});

describe('validation helpers', () => {
  it('validates Google Meet URLs strictly matching backend rules', () => {
    expect(validateGoogleMeetUrl('https://meet.google.com/abc-defg-hij')).toMatchObject({
      ok: true,
      code: 'abc-defg-hij',
    });
    expect(validateGoogleMeetUrl('http://meet.google.com/abc-defg-hij').ok).toBe(false);
    expect(validateGoogleMeetUrl('https://zoom.us/j/123456').ok).toBe(false);
    expect(validateGoogleMeetUrl('https://meet.google.com/').ok).toBe(false);
    expect(validateGoogleMeetUrl('not-a-url').ok).toBe(false);
  });

  it('sanitizes return paths to prevent open redirects and /login loops', () => {
    expect(sanitizeReturnPath('/live/123')).toBe('/live/123');
    expect(sanitizeReturnPath('/meetings/abc?t=15000')).toBe('/meetings/abc?t=15000');
    expect(sanitizeReturnPath('https://evil.example/phish')).toBe('/');
    expect(sanitizeReturnPath('//evil.example/phish')).toBe('/');
    expect(sanitizeReturnPath('/login')).toBe('/');
    expect(sanitizeReturnPath('/login?next=/foo')).toBe('/');
    expect(sanitizeReturnPath(null)).toBe('/');
  });

  it('checks safe http/https URLs and rejects javascript: URIs', () => {
    expect(isSafeHttpUrl('https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:6080/vnc.html')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,hi')).toBe(false);
    expect(isSafeHttpUrl(null)).toBe(false);
  });
});

describe('PikapiApiClient', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(document, 'cookie', {
      writable: true,
      value: `${CSRF_COOKIE_NAME}=test-csrf-token-42`,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    document.cookie = '';
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('attaches X-CSRF-Token on mutating requests and omits it on GET', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ meetings: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ meeting: { id: 'm1' } }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, command: { type: 'mute' } }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ rules: ['salary'] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ deleted: true, id: 'd1' }));

    const client = new PikapiApiClient();

    await client.listMeetings({ filter: 'upcoming', limit: 10 });
    await client.updateMeetingSettings('m1', { skipToday: true });
    await client.sendBotCommand('m1', { type: 'mute' });
    await client.updateNeverDisclose(['salary']);
    await client.deleteContextDocument('d1');

    expect(fetchMock).toHaveBeenCalledTimes(5);

    const [getUrl, getInit] = fetchMock.mock.calls[0]!;
    expect(getUrl).toBe('/api/meetings?filter=upcoming&limit=10');
    expect(getInit?.credentials).toBe('include');
    expect((getInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBeUndefined();

    const [patchUrl, patchInit] = fetchMock.mock.calls[1]!;
    expect(patchUrl).toBe('/api/meetings/m1/settings');
    expect(patchInit?.method).toBe('PATCH');
    expect((patchInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'test-csrf-token-42',
    );
    expect(patchInit?.body).toBe(JSON.stringify({ skipToday: true }));

    const [postUrl, postInit] = fetchMock.mock.calls[2]!;
    expect(postUrl).toBe('/api/meetings/m1/commands');
    expect(postInit?.method).toBe('POST');
    expect((postInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'test-csrf-token-42',
    );

    const [putUrl, putInit] = fetchMock.mock.calls[3]!;
    expect(putUrl).toBe('/api/persona/never-disclose');
    expect(putInit?.method).toBe('PUT');
    expect((putInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'test-csrf-token-42',
    );

    const [delUrl, delInit] = fetchMock.mock.calls[4]!;
    expect(delUrl).toBe('/api/context/documents/d1');
    expect(delInit?.method).toBe('DELETE');
    expect((delInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'test-csrf-token-42',
    );
  });

  it('invokes onUnauthorized and throws ApiClientError on 401', async () => {
    const onUnauthorized = vi.fn();
    const client = new PikapiApiClient({ onUnauthorized });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'unauthorized', message: 'Valid owner session required' }, 401),
    );

    await expect(client.getPersona()).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('does not trigger onUnauthorized on upstream Google OAuth 401 NEEDS_AUTH', async () => {
    const onUnauthorized = vi.fn();
    const client = new PikapiApiClient({ onUnauthorized });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'NEEDS_AUTH', message: 'Google token expired' }, 401),
    );

    await expect(client.syncCalendar()).rejects.toMatchObject({
      status: 401,
      code: 'NEEDS_AUTH',
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('does not trigger onUnauthorized during login attempt', async () => {
    const onUnauthorized = vi.fn();
    const client = new PikapiApiClient({ onUnauthorized });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'invalid_credentials', message: 'Invalid owner credentials' }, 401),
    );

    await expect(client.login({ password: 'wrong' })).rejects.toBeInstanceOf(ApiClientError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('refreshes CSRF token via /api/auth/session and retries once on 403 invalid_csrf_token', async () => {
    const client = new PikapiApiClient();

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ error: 'invalid_csrf_token', message: 'Missing or invalid CSRF token' }, 403),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          user: { email: 'kunal@company.com' },
          csrfToken: 'fresh-csrf-token-99',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, command: { type: 'mute' } }));

    const res = await client.sendBotCommand('m1', { type: 'mute' });
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(fetchMock.mock.calls[1]![0]).toBe('/api/auth/session');
    const retryInit = fetchMock.mock.calls[2]![1];
    expect((retryInit?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'fresh-csrf-token-99',
    );
  });

  it('handles non-JSON 502/504 HTML proxy responses cleanly without JSON parse crash', async () => {
    const client = new PikapiApiClient();

    fetchMock.mockResolvedValueOnce(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const err502 = await client.getDelegateHealth().catch((e: unknown) => e);
    expect(err502).toMatchObject({ status: 502, code: 'http_502' });
    expect((err502 as Error).message).toMatch(/502 Bad Gateway/i);

    fetchMock.mockResolvedValueOnce(
      new Response('<html>504 Gateway Timeout</html>', {
        status: 504,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const err504 = await client.getDelegateHealth().catch((e: unknown) => e);
    expect(err504).toMatchObject({ status: 504, code: 'http_504' });
    expect((err504 as Error).message).toMatch(/504 Gateway Timeout/i);
  });

  it('aborts hung requests after timeout and throws ApiClientError 408', async () => {
    const client = new PikapiApiClient({ defaultTimeoutMs: 30 });

    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    await expect(client.getPersona()).rejects.toMatchObject({
      status: 408,
      code: 'request_timeout',
    });
  });

  it('hits exact intelligence and context search endpoints', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ turn: { id: 't1' }, document: {}, chunksCount: 1 }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ actionItem: { id: 'a1', status: 'done' } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ results: [], droppedRestrictedCount: 1, redactedRulesMatched: [] }),
    );

    const client = new PikapiApiClient();
    await client.correctAgentTurn('t1', 'Use v2 endpoint');
    await client.updateActionItemStatus('a1', 'done');
    await client.searchContext({ query: 'oauth status', liveCall: true });

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/turns/t1/correct');
    expect(fetchMock.mock.calls[0]![1]?.body).toBe(JSON.stringify({ correction: 'Use v2 endpoint' }));

    expect(fetchMock.mock.calls[1]![0]).toBe('/api/action-items/a1');
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('PATCH');

    expect(fetchMock.mock.calls[2]![0]).toBe('/api/context/search');
  });

  it('hits join-now, manual join, retry, and reauth status endpoints with proper methods & CSRF', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ active: true, url: 'http://localhost:6080/vnc.html', startedAt: null, expiresAt: null }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        meetingId: 'm-adhoc',
        jobId: 'join-m-adhoc',
        meetUrl: 'https://meet.google.com/zdx-gfqm-jyu',
        status: 'SCHEDULED',
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, meetingId: 'm1', jobId: 'join-m1', status: 'SCHEDULED' }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, meetingId: 'm2', status: 'SCHEDULED', briefCompiled: true }),
    );

    const client = new PikapiApiClient();
    await client.getReauthStatus();
    await client.joinMeetNow({
      meetUrl: 'https://meet.google.com/zdx-gfqm-jyu',
      mode: 'OBSERVE_ONLY',
    });
    await client.joinMeeting('m1');
    await client.retryMeeting('m2');

    expect(fetchMock.mock.calls[0]![0]).toBe('/api/delegate/reauth');
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('GET');

    expect(fetchMock.mock.calls[1]![0]).toBe('/api/meetings/join-now');
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[1]![1]?.body).toBe(
      JSON.stringify({ meetUrl: 'https://meet.google.com/zdx-gfqm-jyu', mode: 'OBSERVE_ONLY' }),
    );
    expect((fetchMock.mock.calls[1]![1]?.headers as Record<string, string>)[CSRF_HEADER_NAME]).toBe(
      'test-csrf-token-42',
    );

    expect(fetchMock.mock.calls[2]![0]).toBe('/api/meetings/m1/join');
    expect(fetchMock.mock.calls[2]![1]?.method).toBe('POST');

    expect(fetchMock.mock.calls[3]![0]).toBe('/api/meetings/m2/retry');
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('POST');
  });
});
