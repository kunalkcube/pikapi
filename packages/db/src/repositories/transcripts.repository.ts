import type {
  AgentTurnStatus,
  AgentTurnTier,
  ClefChannel,
  ClefDecision,
  TranscriptSegmentSource,
} from '@pikapi/core';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { PikapiDb } from '../client.js';
import {
  agentTurns,
  meetings,
  transcriptSegments,
  type AgentTurnRow,
  type TranscriptSegmentRow,
} from '../schema.js';

export interface AppendTranscriptSegmentInput {
  meetingId: string;
  speakerName: string;
  speakerEmail?: string | null;
  text: string;
  source?: TranscriptSegmentSource;
  startedAtMs: number;
  endedAtMs?: number | null;
  isFinal?: boolean;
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

export class TranscriptRepository {
  constructor(private readonly db: PikapiDb) {}

  async findById(id: string): Promise<TranscriptSegmentRow | null> {
    const rows = await this.db
      .select()
      .from(transcriptSegments)
      .where(eq(transcriptSegments.id, id))
      .limit(1);
    return rows[0] ?? null;
  }

  async appendSegment(input: AppendTranscriptSegmentInput): Promise<TranscriptSegmentRow> {
    const rows = await this.db
      .insert(transcriptSegments)
      .values({
        meetingId: input.meetingId,
        speakerName: input.speakerName,
        speakerEmail: input.speakerEmail ?? null,
        text: input.text,
        source: input.source ?? 'audio',
        startedAtMs: input.startedAtMs,
        endedAtMs: input.endedAtMs ?? null,
        isFinal: input.isFinal ?? true,
        createdAt: new Date(),
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to append transcript segment');
    }
    return row;
  }

  async listByMeeting(meetingId: string, limit = 5_000): Promise<TranscriptSegmentRow[]> {
    return this.db
      .select()
      .from(transcriptSegments)
      .where(eq(transcriptSegments.meetingId, meetingId))
      .orderBy(asc(transcriptSegments.startedAtMs))
      .limit(clampLimit(limit, 5_000, 10_000));
  }

  async getRecentFinalSegments(meetingId: string, limit = 6): Promise<TranscriptSegmentRow[]> {
    const rows = await this.db
      .select()
      .from(transcriptSegments)
      .where(and(eq(transcriptSegments.meetingId, meetingId), eq(transcriptSegments.isFinal, true)))
      .orderBy(desc(transcriptSegments.startedAtMs))
      .limit(clampLimit(limit, 6, 500));
    return rows.reverse();
  }
}

export interface CreateAgentTurnInput {
  meetingId: string;
  triggerSegmentId?: string | null;
  clefDecisionJson?: ClefDecision | null;
  tier: AgentTurnTier;
  channel: ClefChannel;
  spokenText?: string | null;
  citedChunkIds?: string[];
  status?: AgentTurnStatus;
}

export class AgentTurnRepository {
  constructor(private readonly db: PikapiDb) {}

  async findById(id: string): Promise<AgentTurnRow | null> {
    const rows = await this.db.select().from(agentTurns).where(eq(agentTurns.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async create(input: CreateAgentTurnInput): Promise<AgentTurnRow> {
    const rows = await this.db
      .insert(agentTurns)
      .values({
        meetingId: input.meetingId,
        triggerSegmentId: input.triggerSegmentId ?? null,
        clefDecisionJson: input.clefDecisionJson ?? null,
        tier: input.tier,
        channel: input.channel,
        spokenText: input.spokenText ?? null,
        citedChunkIds: input.citedChunkIds ?? [],
        status: input.status ?? 'pending',
        createdAt: new Date(),
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to create agent turn');
    }
    return row;
  }

  async updateStatus(
    id: string,
    status: AgentTurnStatus,
    spokenText?: string | null,
  ): Promise<AgentTurnRow | null> {
    const setFields: { status: AgentTurnStatus; spokenText?: string | null } = { status };
    if (spokenText !== undefined) {
      setFields.spokenText = spokenText;
    }

    const rows = await this.db
      .update(agentTurns)
      .set(setFields)
      .where(eq(agentTurns.id, id))
      .returning();
    return rows[0] ?? null;
  }

  async recordCorrection(id: string, userCorrection: string): Promise<AgentTurnRow | null> {
    const rows = await this.db
      .update(agentTurns)
      .set({
        userCorrection,
        correctedAt: new Date(),
      })
      .where(eq(agentTurns.id, id))
      .returning();
    return rows[0] ?? null;
  }

  async recordCorrectionForUser(
    userId: string,
    id: string,
    userCorrection: string,
  ): Promise<AgentTurnRow | null> {
    const ownedMeetings = this.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(eq(meetings.userId, userId));

    const rows = await this.db
      .update(agentTurns)
      .set({
        userCorrection,
        correctedAt: new Date(),
      })
      .where(and(eq(agentTurns.id, id), inArray(agentTurns.meetingId, ownedMeetings)))
      .returning();
    return rows[0] ?? null;
  }

  async listByMeeting(meetingId: string, limit = 1_000): Promise<AgentTurnRow[]> {
    return this.db
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.meetingId, meetingId))
      .orderBy(asc(agentTurns.createdAt))
      .limit(clampLimit(limit, 1_000, 5_000));
  }
}
