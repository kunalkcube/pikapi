import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export const SECRET_REDACT_PATHS: string[] = [
  'password',
  'passwordHash',
  'ownerPassword',
  'ownerPasswordHash',
  'novncPassword',
  'OWNER_PASSWORD',
  'OWNER_PASSWORD_HASH',
  'NOVNC_PASSWORD',
  'secret',
  'sessionSecret',
  'clientSecret',
  'client_secret',
  'masterEncryptionKey',
  'MASTER_ENCRYPTION_KEY',
  'SESSION_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_WEBHOOK_CHANNEL_TOKEN',
  'webhookChannelToken',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'sessionToken',
  'csrfToken',
  'access_token',
  'refresh_token',
  'id_token',
  'encryptedAccessToken',
  'encryptedRefreshToken',
  'apiKey',
  'api_key',
  'VERLOC_API_KEY',
  'DEEPGRAM_API_KEY',
  'FISH_AUDIO_API_KEY',
  'privateKey',
  'private_key',
  'authorization',
  'Authorization',
  'cookie',
  'Cookie',
  'setCookie',
  '["set-cookie"]',
  '["Set-Cookie"]',
  '["x-csrf-token"]',
  '["X-CSRF-Token"]',
  '["x-api-key"]',
  '["X-API-Key"]',
  '["x-goog-channel-token"]',
  '*.password',
  '*.passwordHash',
  '*.ownerPassword',
  '*.ownerPasswordHash',
  '*.novncPassword',
  '*.secret',
  '*.sessionSecret',
  '*.clientSecret',
  '*.client_secret',
  '*.masterEncryptionKey',
  '*.webhookChannelToken',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.idToken',
  '*.sessionToken',
  '*.csrfToken',
  '*.access_token',
  '*.refresh_token',
  '*.id_token',
  '*.encryptedAccessToken',
  '*.encryptedRefreshToken',
  '*.apiKey',
  '*.api_key',
  '*.privateKey',
  '*.private_key',
  '*.authorization',
  '*.Authorization',
  '*.cookie',
  '*.Cookie',
  '*.setCookie',
  '*.["set-cookie"]',
  '*.["Set-Cookie"]',
  '*.["x-csrf-token"]',
  '*.["x-api-key"]',
  '*.["x-goog-channel-token"]',
  '*.*.password',
  '*.*.passwordHash',
  '*.*.secret',
  '*.*.clientSecret',
  '*.*.client_secret',
  '*.*.token',
  '*.*.accessToken',
  '*.*.refreshToken',
  '*.*.idToken',
  '*.*.sessionToken',
  '*.*.csrfToken',
  '*.*.access_token',
  '*.*.refresh_token',
  '*.*.id_token',
  '*.*.apiKey',
  '*.*.api_key',
  '*.*.privateKey',
  '*.*.authorization',
  '*.*.Authorization',
  '*.*.cookie',
  '*.*.Cookie',
  '*.*.["set-cookie"]',
  '*.*.["Set-Cookie"]',
  '*.*.["x-csrf-token"]',
  '*.*.["x-api-key"]',
  '*.*.["x-goog-channel-token"]',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-csrf-token"]',
  'req.headers["x-api-key"]',
  'req.headers["x-goog-channel-token"]',
  'res.headers["set-cookie"]',
  'res.headers.cookie',
  'headers.authorization',
  'headers.Authorization',
  'headers.cookie',
  'headers.Cookie',
  'headers["set-cookie"]',
  'headers["Set-Cookie"]',
  'headers["x-csrf-token"]',
  'headers["x-api-key"]',
  'headers["x-goog-channel-token"]',
];

export interface CreateLoggerOptions {
  name?: string;
  level?: string;
  destination?: DestinationStream;
  extraRedactPaths?: string[];
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOptions: LoggerOptions = {
    name: options.name ?? 'pikapi',
    level: options.level ?? process.env['LOG_LEVEL'] ?? 'info',
    redact: {
      paths: [...SECRET_REDACT_PATHS, ...(options.extraRedactPaths ?? [])],
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (options.destination) {
    return pino(pinoOptions, options.destination);
  }
  return pino(pinoOptions);
}

export interface MeetingLogContext {
  meetingId: string;
  turnId?: string;
}

export function createMeetingLogger(baseLogger: Logger, context: MeetingLogContext): Logger {
  const bindings: Record<string, string> = {
    meetingId: context.meetingId,
  };
  if (context.turnId !== undefined) {
    bindings['turnId'] = context.turnId;
  }
  return baseLogger.child(bindings);
}

export type { Logger };
