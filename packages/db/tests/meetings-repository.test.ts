import {
  EntityNotFoundError,
  InvalidStateTransitionError,
  OptimisticLockError,
} from '@pikapi/core';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { MeetingRepository, createDb } from '../src/index.js';

interface QueryCall {
  text: string;
  values: unknown[];
}

function createMockMeetingRowValues(overrides: { state?: string; version?: number } = {}) {
  const now = new Date('2026-11-26T05:30:00.000Z');
  // Column order matches `meetings` in schema.ts
  return [
    '11111111-1111-4111-8111-111111111111', // id
    '22222222-2222-4222-8222-222222222222', // user_id
    'cal-event-123', // calendar_event_id
    'https://meet.google.com/abc-defg-hij', // meet_url
    'Daily 11 AM Standup', // title
    null, // description
    [], // attendees_json
    now, // scheduled_start
    now, // scheduled_end
    overrides.state ?? 'SCHEDULED', // state
    overrides.version ?? 1, // version
    true, // auto_join
    false, // skip_today
    null, // morning_note
    null, // compiled_brief_json
    null, // last_error
    null, // joined_at
    null, // ended_at
    now, // created_at
    now, // updated_at
  ];
}

function createMockPool(
  handler: (call: QueryCall) => { rows: unknown[][]; rowCount?: number },
): { pool: Pool; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const mockPool = {
    query: async (
      queryConfig: { text: string; values?: unknown[] } | string,
      values?: unknown[],
    ) => {
      const text = typeof queryConfig === 'string' ? queryConfig : queryConfig.text;
      const params =
        values ?? (typeof queryConfig === 'string' ? [] : (queryConfig.values ?? []));
      const call: QueryCall = { text, values: params };
      calls.push(call);
      const res = handler(call);
      return {
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
      };
    },
    end: async () => {},
  } as unknown as Pool;

  return { pool: mockPool, calls };
}

describe('MeetingRepository Optimistic Locking & State Machine', () => {
  const meetingId = '11111111-1111-4111-8111-111111111111';
  const userId = '22222222-2222-4222-8222-222222222222';

  it('transitions valid state and increments version atomically with WHERE id, version, and state', async () => {
    const { pool, calls } = createMockPool((call) => {
      if (call.text.startsWith('select')) {
        return { rows: [createMockMeetingRowValues({ state: 'SCHEDULED', version: 1 })] };
      }
      if (call.text.startsWith('update "meetings"')) {
        return { rows: [createMockMeetingRowValues({ state: 'PREPARING', version: 2 })] };
      }
      return { rows: [] };
    });

    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    const updated = await repo.transitionState({
      id: meetingId,
      expectedVersion: 1,
      toState: 'PREPARING',
    });

    expect(updated.state).toBe('PREPARING');
    expect(updated.version).toBe(2);

    const updateCall = calls.find((c) => c.text.startsWith('update "meetings"'));
    expect(updateCall).toBeDefined();
    expect(updateCall!.text).toContain('"version" = "meetings"."version" + 1');
    expect(updateCall!.text).toContain('"meetings"."id" = $');
    expect(updateCall!.text).toContain('"meetings"."version" = $');
    expect(updateCall!.text).toContain('"meetings"."state" = $');
    expect(updateCall!.values).toContain(meetingId);
    expect(updateCall!.values).toContain(1);
    expect(updateCall!.values).toContain('SCHEDULED');
    expect(updateCall!.values).toContain('PREPARING');
  });

  it('rejects invalid state transition via @pikapi/core state machine before issuing UPDATE', async () => {
    const { pool, calls } = createMockPool((call) => {
      if (call.text.startsWith('select')) {
        return { rows: [createMockMeetingRowValues({ state: 'SCHEDULED', version: 1 })] };
      }
      return { rows: [] };
    });

    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await expect(
      repo.transitionState({
        id: meetingId,
        expectedVersion: 1,
        toState: 'SPEAKING',
      }),
    ).rejects.toThrowError(InvalidStateTransitionError);

    expect(calls.some((c) => c.text.startsWith('update'))).toBe(false);
  });

  it('throws OptimisticLockError when UPDATE matches 0 rows due to concurrent version bump', async () => {
    const { pool } = createMockPool((call) => {
      if (call.text.startsWith('select')) {
        return { rows: [createMockMeetingRowValues({ state: 'SCHEDULED', version: 1 })] };
      }
      if (call.text.startsWith('update "meetings"')) {
        // Concurrent transaction updated version to 2 first
        return { rows: [], rowCount: 0 };
      }
      return { rows: [] };
    });

    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await expect(
      repo.transitionState({
        id: meetingId,
        expectedVersion: 1,
        toState: 'PREPARING',
      }),
    ).rejects.toThrowError(OptimisticLockError);
  });

  it('throws OptimisticLockError immediately when stored version differs from expectedVersion', async () => {
    const { pool, calls } = createMockPool((call) => {
      if (call.text.startsWith('select')) {
        return { rows: [createMockMeetingRowValues({ state: 'PREPARING', version: 2 })] };
      }
      return { rows: [] };
    });

    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await expect(
      repo.transitionState({
        id: meetingId,
        expectedVersion: 1,
        toState: 'PREPARING',
      }),
    ).rejects.toThrowError(OptimisticLockError);

    expect(calls.some((c) => c.text.startsWith('update'))).toBe(false);
  });

  it('throws OptimisticLockError when using explicit fromState and UPDATE returns 0 rows', async () => {
    const { pool, calls } = createMockPool(() => ({ rows: [], rowCount: 0 }));
    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await expect(
      repo.transitionState({
        id: meetingId,
        userId,
        fromState: 'ACTIVE_LISTENING',
        expectedVersion: 4,
        toState: 'SPEAKING',
      }),
    ).rejects.toThrowError(OptimisticLockError);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain('update "meetings"');
    expect(calls[0]!.text).toContain('"meetings"."state" = $');
    expect(calls[0]!.text).toContain('"meetings"."user_id" = $');
  });

  it('scopes updateSettings, findByIdForUser, and bounded list queries properly', async () => {
    const { pool, calls } = createMockPool((call) => {
      if (call.text.startsWith('update "meetings"')) {
        return { rows: [createMockMeetingRowValues()] };
      }
      return { rows: [createMockMeetingRowValues()] };
    });
    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await repo.findByIdForUser(userId, meetingId);
    expect(calls[0]!.text).toContain('"meetings"."id" = $');
    expect(calls[0]!.text).toContain('"meetings"."user_id" = $');

    await repo.updateSettings({ id: meetingId, userId, skipToday: true });
    expect(calls[1]!.text).toContain('"meetings"."id" = $');
    expect(calls[1]!.text).toContain('"meetings"."user_id" = $');

    await repo.listUpcoming(userId, new Date('2026-11-26T00:00:00.000Z'), 9999);
    expect(calls[2]!.text).toContain('limit $');
    expect(calls[2]!.values).toContain(500);
  });

  it('throws EntityNotFoundError when meeting does not exist', async () => {
    const { pool } = createMockPool(() => ({ rows: [] }));
    const { db } = createDb(pool);
    const repo = new MeetingRepository(db);

    await expect(
      repo.transitionState({
        id: meetingId,
        expectedVersion: 1,
        toState: 'PREPARING',
      }),
    ).rejects.toThrowError(EntityNotFoundError);
  });
});
