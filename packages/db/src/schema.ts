import type {
  ActionItemOwnerBucket,
  ActionItemStatus,
  AgentTurnStatus,
  AgentTurnTier,
  ClefChannel,
  ClefDecision,
  ContextSourceType,
  DeferredQuestion,
  MeetingAttendee,
  MeetingDecision,
  MeetingState,
  MeetingTopic,
  OwnerPresencePolicy,
  PreCallBrief,
  SensitivityLevel,
  StyleExample,
  TranscriptSegmentSource,
} from '@pikapi/core';
import { type SQL, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  delegateEmail: text('delegate_email').notNull(),
  displayName: text('display_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    encryptedAccessToken: text('encrypted_access_token').notNull(),
    encryptedRefreshToken: text('encrypted_refresh_token').notNull(),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('oauth_tokens_user_provider_idx').on(table.userId, table.provider)],
);

export const personaProfiles = pgTable('persona_profiles', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  roleSummary: text('role_summary').notNull().default(''),
  currentFocus: text('current_focus').notNull().default(''),
  styleGuide: text('style_guide').notNull().default(''),
  styleExamplesJson: jsonb('style_examples_json')
    .$type<StyleExample[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  neverDiscloseRules: text('never_disclose_rules')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  voiceId: text('voice_id'),
  gmailAllowlist: text('gmail_allowlist')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  driveAllowlist: text('drive_allowlist')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  ownerPresencePolicy: text('owner_presence_policy')
    .$type<OwnerPresencePolicy>()
    .notNull()
    .default('shadow_notetaker'),
  dailyAutoJoinDefault: boolean('daily_auto_join_default').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const contextDocuments = pgTable(
  'context_documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').$type<ContextSourceType>().notNull(),
    sourceId: text('source_id').notNull(),
    title: text('title').notNull(),
    sensitivity: text('sensitivity').$type<SensitivityLevel>().notNull().default('internal_only'),
    metadataJson: jsonb('metadata_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    syncedAt: timestamp('synced_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('context_documents_user_source_idx').on(
      table.userId,
      table.sourceType,
      table.sourceId,
    ),
    index('context_documents_user_sensitivity_idx').on(table.userId, table.sensitivity),
  ],
);

export const contextChunks = pgTable(
  'context_chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => contextDocuments.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').$type<ContextSourceType>().notNull(),
    sourceId: text('source_id').notNull(),
    sensitivity: text('sensitivity').$type<SensitivityLevel>().notNull().default('internal_only'),
    chunkIndex: integer('chunk_index').notNull().default(0),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    tsv: tsvector('tsv').generatedAlwaysAs((): SQL => sql`to_tsvector('english', content)`),
    embedding: vector('embedding', { dimensions: 1024 }),
    metadataJson: jsonb('metadata_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('context_chunks_doc_chunk_idx').on(table.documentId, table.chunkIndex),
    index('context_chunks_user_sensitivity_idx').on(table.userId, table.sensitivity),
    index('context_chunks_content_hash_idx').on(table.contentHash),
    index('context_chunks_tsv_gin_idx').using('gin', table.tsv),
    index('context_chunks_embedding_hnsw_idx').using(
      'hnsw',
      table.embedding.op('vector_cosine_ops'),
    ),
  ],
);

export const meetings = pgTable(
  'meetings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    calendarEventId: text('calendar_event_id').notNull().unique(),
    meetUrl: text('meet_url'),
    title: text('title').notNull(),
    description: text('description'),
    attendeesJson: jsonb('attendees_json')
      .$type<MeetingAttendee[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    scheduledStart: timestamp('scheduled_start', { withTimezone: true }).notNull(),
    scheduledEnd: timestamp('scheduled_end', { withTimezone: true }).notNull(),
    state: text('state').$type<MeetingState>().notNull().default('SCHEDULED'),
    version: integer('version').notNull().default(1),
    autoJoin: boolean('auto_join').notNull().default(true),
    skipToday: boolean('skip_today').notNull().default(false),
    morningNote: text('morning_note'),
    compiledBriefJson: jsonb('compiled_brief_json').$type<PreCallBrief | null>(),
    lastError: text('last_error'),
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('meetings_user_start_idx').on(table.userId, table.scheduledStart),
    index('meetings_state_start_idx').on(table.state, table.scheduledStart),
  ],
);

export const transcriptSegments = pgTable(
  'transcript_segments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    meetingId: uuid('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    speakerName: text('speaker_name').notNull(),
    speakerEmail: text('speaker_email'),
    text: text('text').notNull(),
    source: text('source').$type<TranscriptSegmentSource>().notNull().default('audio'),
    startedAtMs: bigint('started_at_ms', { mode: 'number' }).notNull(),
    endedAtMs: bigint('ended_at_ms', { mode: 'number' }),
    isFinal: boolean('is_final').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('transcript_segments_meeting_time_idx').on(table.meetingId, table.startedAtMs)],
);

export const agentTurns = pgTable(
  'agent_turns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    meetingId: uuid('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    triggerSegmentId: uuid('trigger_segment_id').references(() => transcriptSegments.id, {
      onDelete: 'set null',
    }),
    clefDecisionJson: jsonb('clef_decision_json').$type<ClefDecision | null>(),
    tier: text('tier').$type<AgentTurnTier>().notNull(),
    channel: text('channel').$type<ClefChannel>().notNull(),
    spokenText: text('spoken_text'),
    citedChunkIds: uuid('cited_chunk_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    status: text('status').$type<AgentTurnStatus>().notNull().default('pending'),
    userCorrection: text('user_correction'),
    correctedAt: timestamp('corrected_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('agent_turns_meeting_created_idx').on(table.meetingId, table.createdAt)],
);

export const meetingSummaries = pgTable('meeting_summaries', {
  id: uuid('id').defaultRandom().primaryKey(),
  meetingId: uuid('meeting_id')
    .notNull()
    .unique()
    .references(() => meetings.id, { onDelete: 'cascade' }),
  tldr: text('tldr').notNull(),
  topicsJson: jsonb('topics_json')
    .$type<MeetingTopic[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  decisionsJson: jsonb('decisions_json')
    .$type<MeetingDecision[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  deferredQuestionsJson: jsonb('deferred_questions_json')
    .$type<DeferredQuestion[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  emailedAt: timestamp('emailed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const actionItems = pgTable(
  'action_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    meetingId: uuid('meeting_id')
      .notNull()
      .references(() => meetings.id, { onDelete: 'cascade' }),
    ownerBucket: text('owner_bucket').$type<ActionItemOwnerBucket>().notNull(),
    ownerName: text('owner_name').notNull(),
    title: text('title').notNull(),
    dueHint: text('due_hint'),
    status: text('status').$type<ActionItemStatus>().notNull().default('open'),
    sourceQuote: text('source_quote'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('action_items_meeting_bucket_status_idx').on(
      table.meetingId,
      table.ownerBucket,
      table.status,
    ),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type OAuthTokenRow = typeof oauthTokens.$inferSelect;
export type NewOAuthTokenRow = typeof oauthTokens.$inferInsert;
export type PersonaProfileRow = typeof personaProfiles.$inferSelect;
export type NewPersonaProfileRow = typeof personaProfiles.$inferInsert;
export type ContextDocumentRow = typeof contextDocuments.$inferSelect;
export type NewContextDocumentRow = typeof contextDocuments.$inferInsert;
export type ContextChunkRow = typeof contextChunks.$inferSelect;
export type NewContextChunkRow = typeof contextChunks.$inferInsert;
export type MeetingRow = typeof meetings.$inferSelect;
export type NewMeetingRow = typeof meetings.$inferInsert;
export type TranscriptSegmentRow = typeof transcriptSegments.$inferSelect;
export type NewTranscriptSegmentRow = typeof transcriptSegments.$inferInsert;
export type AgentTurnRow = typeof agentTurns.$inferSelect;
export type NewAgentTurnRow = typeof agentTurns.$inferInsert;
export type MeetingSummaryRow = typeof meetingSummaries.$inferSelect;
export type NewMeetingSummaryRow = typeof meetingSummaries.$inferInsert;
export type ActionItemRow = typeof actionItems.$inferSelect;
export type NewActionItemRow = typeof actionItems.$inferInsert;
