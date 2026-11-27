import type {
  ActionItemOwnerBucket,
  ActionItemStatus,
  DeferredQuestion,
  MeetingDecision,
  MeetingTopic,
} from '@pikapi/core';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { PikapiDb } from '../client.js';
import {
  actionItems,
  meetings,
  meetingSummaries,
  type ActionItemRow,
  type MeetingSummaryRow,
  type NewActionItemRow,
} from '../schema.js';

export interface UpsertMeetingSummaryInput {
  meetingId: string;
  tldr: string;
  topicsJson?: MeetingTopic[];
  decisionsJson?: MeetingDecision[];
  deferredQuestionsJson?: DeferredQuestion[];
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const intVal = Math.trunc(value);
  if (intVal < 1) return 1;
  if (intVal > max) return max;
  return intVal;
}

export class MeetingSummaryRepository {
  constructor(private readonly db: PikapiDb) {}

  async findByMeetingId(meetingId: string): Promise<MeetingSummaryRow | null> {
    const rows = await this.db
      .select()
      .from(meetingSummaries)
      .where(eq(meetingSummaries.meetingId, meetingId))
      .limit(1);
    return rows[0] ?? null;
  }

  async upsert(input: UpsertMeetingSummaryInput): Promise<MeetingSummaryRow> {
    const now = new Date();
    const rows = await this.db
      .insert(meetingSummaries)
      .values({
        meetingId: input.meetingId,
        tldr: input.tldr,
        topicsJson: input.topicsJson ?? [],
        decisionsJson: input.decisionsJson ?? [],
        deferredQuestionsJson: input.deferredQuestionsJson ?? [],
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: meetingSummaries.meetingId,
        set: {
          tldr: input.tldr,
          topicsJson: input.topicsJson ?? [],
          decisionsJson: input.decisionsJson ?? [],
          deferredQuestionsJson: input.deferredQuestionsJson ?? [],
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert meeting summary');
    }
    return row;
  }

  async markEmailed(meetingId: string, emailedAt: Date = new Date()): Promise<MeetingSummaryRow | null> {
    const rows = await this.db
      .update(meetingSummaries)
      .set({ emailedAt, updatedAt: new Date() })
      .where(eq(meetingSummaries.meetingId, meetingId))
      .returning();
    return rows[0] ?? null;
  }
}

export interface CreateActionItemInput {
  ownerBucket: ActionItemOwnerBucket;
  ownerName: string;
  title: string;
  dueHint?: string | null;
  status?: ActionItemStatus;
  sourceQuote?: string | null;
}

export class ActionItemRepository {
  constructor(private readonly db: PikapiDb) {}

  async findById(id: string): Promise<ActionItemRow | null> {
    const rows = await this.db.select().from(actionItems).where(eq(actionItems.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async replaceForMeeting(
    meetingId: string,
    items: CreateActionItemInput[],
  ): Promise<ActionItemRow[]> {
    return this.db.transaction(async (tx) => {
      await tx.delete(actionItems).where(eq(actionItems.meetingId, meetingId));
      if (items.length === 0) {
        return [];
      }
      const now = new Date();
      const values: NewActionItemRow[] = items.map((item) => ({
        meetingId,
        ownerBucket: item.ownerBucket,
        ownerName: item.ownerName,
        title: item.title,
        dueHint: item.dueHint ?? null,
        status: item.status ?? 'open',
        sourceQuote: item.sourceQuote ?? null,
        createdAt: now,
        updatedAt: now,
      }));
      return tx.insert(actionItems).values(values).returning();
    });
  }

  async listByMeeting(meetingId: string, limit = 500): Promise<ActionItemRow[]> {
    return this.db
      .select()
      .from(actionItems)
      .where(eq(actionItems.meetingId, meetingId))
      .orderBy(asc(actionItems.createdAt))
      .limit(clampLimit(limit, 500, 1_000));
  }

  async updateStatus(id: string, status: ActionItemStatus): Promise<ActionItemRow | null> {
    const rows = await this.db
      .update(actionItems)
      .set({ status, updatedAt: new Date() })
      .where(eq(actionItems.id, id))
      .returning();
    return rows[0] ?? null;
  }

  async updateStatusForUser(
    userId: string,
    id: string,
    status: ActionItemStatus,
  ): Promise<ActionItemRow | null> {
    const ownedMeetings = this.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(eq(meetings.userId, userId));

    const rows = await this.db
      .update(actionItems)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(actionItems.id, id), inArray(actionItems.meetingId, ownedMeetings)))
      .returning();
    return rows[0] ?? null;
  }
}
