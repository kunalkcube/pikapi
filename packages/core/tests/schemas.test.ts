import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BotCommandSchema,
  ClefDecisionSchema,
  ConfigValidationError,
  LiveMeetingEventSchema,
  PersonaProfileSchema,
  parseConfig,
} from '../src/index.js';

describe('Domain Schemas & Config Parser', () => {
  it('parses valid environment config with defaults', () => {
    const config = parseConfig({
      DATABASE_URL: 'postgres://pikapi:pikapi@localhost:5432/pikapi',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      SESSION_SECRET: 'a-very-long-session-secret-12345',
      OWNER_EMAIL: 'kunal@company.com',
    });

    expect(config.PG_POOL_MAX).toBe(10);
    expect(config.VERLOC_BASE_URL).toBe('http://localhost:8787/v1');
    expect(config.VERLOC_CLEF_MODEL).toBe('cf/clef');
    expect(config.API_PORT).toBe(4000);
  });

  it('throws ConfigValidationError on missing required fields, malformed master key, or invalid DB/Redis URLs', () => {
    expect(() => parseConfig({ OWNER_EMAIL: 'not-an-email' })).toThrowError(ConfigValidationError);

    expect(() =>
      parseConfig({
        DATABASE_URL: 'postgres://pikapi:pikapi@localhost:5432/pikapi',
        MASTER_ENCRYPTION_KEY: 'too-short-not-32-bytes',
        SESSION_SECRET: 'a-very-long-session-secret-12345',
        OWNER_EMAIL: 'kunal@company.com',
      }),
    ).toThrowError(ConfigValidationError);

    expect(() =>
      parseConfig({
        DATABASE_URL: 'http://not-postgres.example.com/db',
        MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        SESSION_SECRET: 'a-very-long-session-secret-12345',
        OWNER_EMAIL: 'kunal@company.com',
      }),
    ).toThrowError(ConfigValidationError);

    expect(() =>
      parseConfig({
        DATABASE_URL: 'postgres://pikapi:pikapi@localhost:5432/pikapi',
        REDIS_URL: 'http://not-redis.example.com:6379',
        MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        SESSION_SECRET: 'a-very-long-session-secret-12345',
        OWNER_EMAIL: 'kunal@company.com',
      }),
    ).toThrowError(ConfigValidationError);
  });

  it('validates PersonaProfile, ClefDecision, LiveMeetingEvent, and BotCommand schemas', () => {
    const now = new Date().toISOString();
    const id = '11111111-1111-4111-8111-111111111111';

    const profile = PersonaProfileSchema.parse({
      id,
      userId: id,
      roleSummary: 'Staff Engineer leading Auth & Platform',
      currentFocus: 'Shipping OAuth migration',
      styleGuide: 'Crisp, direct, 1-3 sentences',
      styleExamples: [{ context: 'Standup status', reply: 'Finished OAuth migration yesterday.' }],
      neverDiscloseRules: ['compensation', 'HR'],
      voiceId: 'fish-voice-1',
      gmailAllowlist: ['eng-updates'],
      driveAllowlist: ['Engineering Specs'],
      ownerPresencePolicy: 'shadow_notetaker',
      dailyAutoJoinDefault: true,
      createdAt: now,
      updatedAt: now,
    });
    expect(profile.ownerPresencePolicy).toBe('shadow_notetaker');

    const clef = ClefDecisionSchema.parse({
      addressed: 'yes',
      confidence: 0.92,
      tier: 'tier1_grounded_fact',
      channel: 'voice',
    });
    expect(clef.addressed).toBe('yes');

    const event = LiveMeetingEventSchema.parse({
      type: 'state_changed',
      meetingId: id,
      fromState: 'SCHEDULED',
      toState: 'PREPARING',
      version: 2,
      timestamp: now,
    });
    expect(event.type).toBe('state_changed');

    const cmd = BotCommandSchema.parse({
      type: 'whisper',
      meetingId: id,
      text: 'Tell Priya the PR merges at 3 PM',
      issuedAt: now,
      issuedBy: 'kunal@company.com',
    });
    expect(cmd.type).toBe('whisper');
  });
});
