import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, createMeetingLogger } from '../src/index.js';

describe('Structured Pino Logger', () => {
  it('redacts tokens, passwords, API keys, cookies, set-cookie, webhook tokens, and authorization headers', () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        callback();
      },
    });

    const logger = createLogger({ level: 'info', destination });
    const secrets = {
      accessToken: 'secret-access-token-123',
      refreshToken: 'secret-refresh-token-456',
      password: 'super-secret-password',
      apiKey: 'dg-secret-api-key',
      clientSecret: 'google-client-secret-789',
      csrfToken: 'top-level-csrf-secret',
      sessionToken: 'top-level-session-secret',
      novncPassword: 'vnc-secret-password',
      oauth: {
        access_token: 'nested-oauth-access-token',
        refresh_token: 'nested-oauth-refresh-token',
        client_secret: 'nested-client-secret',
      },
      req: {
        headers: {
          authorization: 'Bearer ultra-secret-bearer',
          cookie: 'pikapi_session=secret-cookie-value',
          'x-csrf-token': 'secret-csrf-value',
          'x-api-key': 'secret-x-api-key',
          'x-goog-channel-token': 'secret-google-webhook-token',
        },
      },
      res: {
        headers: {
          'set-cookie': 'pikapi_session=secret-set-cookie-value; HttpOnly',
        },
      },
    };

    const meetingLogger = createMeetingLogger(logger, {
      meetingId: '11111111-1111-4111-8111-111111111111',
      turnId: '22222222-2222-4222-8222-222222222222',
    });

    meetingLogger.info(secrets, 'Processing meeting turn');

    const output = chunks.join('');
    expect(output).toContain('11111111-1111-4111-8111-111111111111');
    expect(output).toContain('22222222-2222-4222-8222-222222222222');
    expect(output).toContain('[REDACTED]');

    for (const secretValue of [
      'secret-access-token-123',
      'secret-refresh-token-456',
      'super-secret-password',
      'dg-secret-api-key',
      'google-client-secret-789',
      'top-level-csrf-secret',
      'top-level-session-secret',
      'vnc-secret-password',
      'nested-oauth-access-token',
      'nested-oauth-refresh-token',
      'nested-client-secret',
      'Bearer ultra-secret-bearer',
      'secret-cookie-value',
      'secret-csrf-value',
      'secret-x-api-key',
      'secret-google-webhook-token',
      'secret-set-cookie-value',
    ]) {
      expect(output).not.toContain(secretValue);
    }
  });
});
