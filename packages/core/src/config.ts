import { z } from 'zod';
import { validateMasterKey } from './crypto.js';
import { ConfigValidationError } from './errors.js';

const optionalString = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    schema.optional(),
  );

const optionalBoolean = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase();
    if (normalized === '') return undefined;
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return val;
}, z.boolean().optional());

function isValidUrlWithProtocols(raw: string, protocols: readonly string[]): boolean {
  try {
    const parsed = new URL(raw);
    return protocols.includes(parsed.protocol);
  } catch {
    return false;
  }
}

export const EnvConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    DATABASE_URL: z
      .string()
      .trim()
      .min(1)
      .refine((val) => isValidUrlWithProtocols(val, ['postgres:', 'postgresql:']), {
        message: 'DATABASE_URL must be a valid postgres:// or postgresql:// URL',
      }),
    PG_POOL_MAX: z.coerce.number().int().positive().max(100).default(10),

    REDIS_URL: z
      .string()
      .trim()
      .min(1)
      .default('redis://localhost:6379')
      .refine((val) => isValidUrlWithProtocols(val, ['redis:', 'rediss:']), {
        message: 'REDIS_URL must be a valid redis:// or rediss:// URL',
      }),

    MASTER_ENCRYPTION_KEY: z.string().trim().min(1),
    SESSION_SECRET: z.string().trim().min(16),
    COOKIE_SECURE: optionalBoolean,
    OWNER_EMAIL: z.string().trim().email(),
    DELEGATE_EMAIL: optionalString(z.string().trim().email()),
    OWNER_PASSWORD: optionalString(z.string().min(1)),
    OWNER_PASSWORD_HASH: optionalString(z.string().min(1)),

    VERLOC_BASE_URL: z.string().url().default('http://localhost:8787/v1'),
    VERLOC_API_KEY: optionalString(z.string()),
    VERLOC_CLEF_MODEL: z.string().default('cf/clef'),
    VERLOC_LIVE_MODEL: z.string().default('wb/deepseek-ai/DeepSeek-V4.1-Flash-1017'),
    VERLOC_SYNTHESIS_MODEL: z.string().default('wb/zai-org/GLM-5.3'),
    VERLOC_EMBEDDING_MODEL: z.string().default('vl/voyage/voyage-4-large'),

    DEEPGRAM_API_KEY: optionalString(z.string()),
    FISH_AUDIO_API_KEY: optionalString(z.string()),
    FISH_AUDIO_VOICE_ID: optionalString(z.string()),
    FISH_AUDIO_MODEL: z.string().default('s2.1-pro'),

    GOOGLE_CLIENT_ID: optionalString(z.string()),
    GOOGLE_CLIENT_SECRET: optionalString(z.string()),
    GOOGLE_REDIRECT_URI: optionalString(z.string().url()),
    GOOGLE_WEBHOOK_CHANNEL_TOKEN: optionalString(z.string().min(1)),

    API_HOST: z.string().default('0.0.0.0'),
    API_PORT: z.coerce.number().int().positive().max(65535).default(4000),
    WEB_PORT: z.coerce.number().int().positive().max(65535).default(3000),
    PUBLIC_WEB_URL: optionalString(z.string().url()),
    NEXT_PUBLIC_API_URL: optionalString(z.string().url()),
    NOVNC_PASSWORD: optionalString(z.string()),
    ALERT_WEBHOOK_URL: optionalString(
      z
        .string()
        .trim()
        .refine((val) => isValidUrlWithProtocols(val, ['http:', 'https:']), {
          message: 'ALERT_WEBHOOK_URL must be a valid http:// or https:// URL',
        }),
    ),
    METRICS_TOKEN: optionalString(z.string().trim().min(16)),
  })
  .superRefine((data, ctx) => {
    try {
      validateMasterKey(data.MASTER_ENCRYPTION_KEY);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MASTER_ENCRYPTION_KEY'],
        message:
          err instanceof Error
            ? err.message
            : 'MASTER_ENCRYPTION_KEY must be a 64-character hex string or 32-byte base64 string',
      });
    }
  });

export type AppConfig = z.infer<typeof EnvConfigSchema>;

export function parseConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = EnvConfigSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}
