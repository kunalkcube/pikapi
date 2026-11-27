import {
  EntityNotFoundError,
  OptimisticLockError,
  assertTransition,
  type MeetingAttendee,
  type MeetingState,
  type PreCallBrief,
} from '@pikapi/core';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { PikapiDb } from '../client.js';
import { meetings, type MeetingRow, type NewMeetingRow } from '../schema.js';

export interface UpsertMeetingFromCalendarInput {
  userId: string;
  calendarEventId: string;
  meetUrl?: string | null;
  title: string;
  description?: string | null;
  attendeesJson?: MeetingAttendee[];
  scheduledStart: Date;
  scheduledEnd: Date;
  autoJoin?: boolean;
}

export interface UpdateMeetingSettingsInput {
  id: string;
  userId?: string;
  autoJoin?: boolean;
  skipToday?: boolean;
  morningNote?: string | null;
}

export interface TransitionMeetingStateInput {
  id: string;
  userId?: string;
  expectedVersion: number;
  toState: MeetingState;
  fromState?: MeetingState;
  lastError?: string | null;
  joinedAt?: Date | null;
  endedAt?: Date | null;
}

const MAX_MEETINGS_LIST_LIMIT = 500;

function clampLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const intVal = Math.trunc(value);
  if (intVal < 1) return 1;
  if (intVal > MAX_MEETINGS_LIST_LIMIT) return MAX_MEETINGS_LIST_LIMIT;
  return intVal;
}

export class MeetingRepository {
  constructor(private readonly db: PikapiDb) {}

  async findById(id: string): Promise<MeetingRow | null> {
    const rows = await this.db.select().from(meetings).where(eq(meetings.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async findByIdForUser(userId: string, id: string): Promise<MeetingRow | null> {
    const rows = await this.db
      .select()
      .from(meetings)
      .where(and(eq(meetings.id, id), eq(meetings.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async findByCalendarEventId(calendarEventId: string): Promise<MeetingRow | null> {
    const rows = await this.db
      .select()
      .from(meetings)
      .where(eq(meetings.calendarEventId, calendarEventId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Finds the best existing meeting for the same user and Google Meet URL within
   * [windowStart, windowEnd], preferring non-ad-hoc calendar events in joinable states.
   */
  async findMatchingByMeetUrlInWindow(
    userId: string,
    meetUrl: string,
    windowStart: Date,
    windowEnd: Date,
  ): Promise<MeetingRow | null> {
    const joinableStates: MeetingState[] = [
      'SCHEDULED',
      'PREPARING',
      'FAILED',
      'NEEDS_AUTH',
      'JOINING',
      'IN_LOBBY',
      'ACTIVE_LISTENING',
      'SPEAKING',
      'SHADOW_NOTETAKER',
    ];
    const rows = await this.db
      .select()
      .from(meetings)
      .where(
        and(
          eq(meetings.userId, userId),
          eq(meetings.meetUrl, meetUrl),
          gte(meetings.scheduledEnd, windowStart),
          lte(meetings.scheduledStart, windowEnd),
          inArray(meetings.state, joinableStates),
        ),
      )
      .orderBy(asc(meetings.scheduledStart))
      .limit(10);

    if (rows.length === 0) return null;

    // Prefer calendar-synced events over adhoc-* rows, and closest scheduledStart to now
    const nowMs = Date.now();
    const sorted = [...rows].sort((a, b) => {
      const aAdHoc = a.calendarEventId.startsWith('adhoc-') ? 1 : 0;
      const bAdHoc = b.calendarEventId.startsWith('adhoc-') ? 1 : 0;
      if (aAdHoc !== bAdHoc) return aAdHoc - bAdHoc;
      return (
        Math.abs(a.scheduledStart.getTime() - nowMs) -
        Math.abs(b.scheduledStart.getTime() - nowMs)
      );
    });
    return sorted[0] ?? null;
  }

  async listUpcoming(
    userId: string,
    fromTime: Date = new Date(),
    limit = 200,
  ): Promise<MeetingRow[]> {
    return this.db
      .select()
      .from(meetings)
      .where(and(eq(meetings.userId, userId), gte(meetings.scheduledEnd, fromTime)))
      .orderBy(asc(meetings.scheduledStart))
      .limit(clampLimit(limit, 200));
  }

  async listByStates(states: MeetingState[], limit = 200): Promise<MeetingRow[]> {
    if (states.length === 0) return [];
    return this.db
      .select()
      .from(meetings)
      .where(inArray(meetings.state, states))
      .orderBy(asc(meetings.scheduledStart))
      .limit(clampLimit(limit, 200));
  }

  async listRecent(userId: string, limit = 25): Promise<MeetingRow[]> {
    return this.db
      .select()
      .from(meetings)
      .where(eq(meetings.userId, userId))
      .orderBy(desc(meetings.scheduledStart))
      .limit(clampLimit(limit, 25));
  }

  async upsertFromCalendar(input: UpsertMeetingFromCalendarInput): Promise<MeetingRow> {
    const now = new Date();
    const values: NewMeetingRow = {
      userId: input.userId,
      calendarEventId: input.calendarEventId,
      meetUrl: input.meetUrl ?? null,
      title: input.title,
      description: input.description ?? null,
      attendeesJson: input.attendeesJson ?? [],
      scheduledStart: input.scheduledStart,
      scheduledEnd: input.scheduledEnd,
      autoJoin: input.autoJoin ?? true,
      createdAt: now,
      updatedAt: now,
    };

    const rows = await this.db
      .insert(meetings)
      .values(values)
      .onConflictDoUpdate({
        target: meetings.calendarEventId,
        targetWhere: undefined,
        where: eq(meetings.userId, input.userId),
        set: {
          meetUrl: input.meetUrl ?? null,
          title: input.title,
          description: input.description ?? null,
          attendeesJson: input.attendeesJson ?? [],
          scheduledStart: input.scheduledStart,
          scheduledEnd: input.scheduledEnd,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert meeting from calendar');
    }
    return row;
  }

  async updateSettings(input: UpdateMeetingSettingsInput): Promise<MeetingRow> {
    const setFields: Partial<NewMeetingRow> = { updatedAt: new Date() };
    if (input.autoJoin !== undefined) setFields.autoJoin = input.autoJoin;
    if (input.skipToday !== undefined) setFields.skipToday = input.skipToday;
    if (input.morningNote !== undefined) setFields.morningNote = input.morningNote;

    const whereClause =
      input.userId !== undefined
        ? and(eq(meetings.id, input.id), eq(meetings.userId, input.userId))
        : eq(meetings.id, input.id);

    const rows = await this.db.update(meetings).set(setFields).where(whereClause).returning();

    const row = rows[0];
    if (!row) {
      throw new EntityNotFoundError('Meeting', input.id);
    }
    return row;
  }

  async saveCompiledBrief(
    id: string,
    brief: PreCallBrief,
    userId?: string,
  ): Promise<MeetingRow> {
    const whereClause =
      userId !== undefined
        ? and(eq(meetings.id, id), eq(meetings.userId, userId))
        : eq(meetings.id, id);

    const rows = await this.db
      .update(meetings)
      .set({
        compiledBriefJson: brief,
        updatedAt: new Date(),
      })
      .where(whereClause)
      .returning();

    const row = rows[0];
    if (!row) {
      throw new EntityNotFoundError('Meeting', id);
    }
    return row;
  }

  async transitionState(input: TransitionMeetingStateInput): Promise<MeetingRow> {
    let expectedFromState: MeetingState;

    if (input.fromState !== undefined) {
      assertTransition(input.fromState, input.toState);
      expectedFromState = input.fromState;
    } else {
      const existing =
        input.userId !== undefined
          ? await this.findByIdForUser(input.userId, input.id)
          : await this.findById(input.id);
      if (!existing) {
        throw new EntityNotFoundError('Meeting', input.id);
      }
      if (existing.version !== input.expectedVersion) {
        throw new OptimisticLockError('Meeting', input.id, input.expectedVersion);
      }
      assertTransition(existing.state, input.toState);
      expectedFromState = existing.state;
    }

    const now = new Date();
    const updateFields: Record<string, unknown> = {
      state: input.toState,
      version: sql`${meetings.version} + 1`,
      updatedAt: now,
    };

    if (input.lastError !== undefined) {
      updateFields['lastError'] = input.lastError;
    }
    if (input.joinedAt !== undefined) {
      updateFields['joinedAt'] = input.joinedAt;
    }
    if (input.endedAt !== undefined) {
      updateFields['endedAt'] = input.endedAt;
    }

    const whereConditions = [
      eq(meetings.id, input.id),
      eq(meetings.version, input.expectedVersion),
      eq(meetings.state, expectedFromState),
    ];
    if (input.userId !== undefined) {
      whereConditions.push(eq(meetings.userId, input.userId));
    }

    const updated = await this.db
      .update(meetings)
      .set(updateFields)
      .where(and(...whereConditions))
      .returning();

    const row = updated[0];
    if (!row) {
      throw new OptimisticLockError('Meeting', input.id, input.expectedVersion);
    }
    return row;
  }
}
