import { z } from 'zod';
import { MeetingStateSchema } from './state-machine.js';

export const ContextSourceTypeSchema = z.enum([
  'vault',
  'gmail',
  'drive',
  'meeting',
  'daily_note',
]);
export type ContextSourceType = z.infer<typeof ContextSourceTypeSchema>;

export const SensitivityLevelSchema = z.enum([
  'public_team',
  'internal_only',
  'restricted',
]);
export type SensitivityLevel = z.infer<typeof SensitivityLevelSchema>;

export const OwnerPresencePolicySchema = z.enum(['shadow_notetaker', 'auto_leave']);
export type OwnerPresencePolicy = z.infer<typeof OwnerPresencePolicySchema>;

export const UserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  delegateEmail: z.string().email(),
  displayName: z.string().min(1),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type User = z.infer<typeof UserSchema>;

export const OAuthTokenSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  provider: z.string().min(1),
  encryptedAccessToken: z.string().min(1),
  encryptedRefreshToken: z.string().min(1),
  scopes: z.array(z.string()),
  expiresAt: z.coerce.date(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type OAuthToken = z.infer<typeof OAuthTokenSchema>;

export const StyleExampleSchema = z.object({
  context: z.string().min(1).max(2000),
  reply: z.string().min(1).max(2000),
});
export type StyleExample = z.infer<typeof StyleExampleSchema>;

export const PersonaProfileSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  roleSummary: z.string(),
  currentFocus: z.string(),
  styleGuide: z.string(),
  styleExamples: z.array(StyleExampleSchema),
  neverDiscloseRules: z.array(z.string()),
  voiceId: z.string().nullable(),
  gmailAllowlist: z.array(z.string()),
  driveAllowlist: z.array(z.string()),
  ownerPresencePolicy: OwnerPresencePolicySchema,
  dailyAutoJoinDefault: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type PersonaProfile = z.infer<typeof PersonaProfileSchema>;

export const ContextDocumentSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  sourceType: ContextSourceTypeSchema,
  sourceId: z.string().min(1),
  title: z.string().min(1),
  sensitivity: SensitivityLevelSchema,
  metadata: z.record(z.unknown()),
  syncedAt: z.coerce.date(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type ContextDocument = z.infer<typeof ContextDocumentSchema>;

export const ContextChunkSchema = z.object({
  id: z.string().uuid(),
  documentId: z.string().uuid(),
  userId: z.string().uuid(),
  sourceType: ContextSourceTypeSchema,
  sourceId: z.string().min(1),
  sensitivity: SensitivityLevelSchema,
  chunkIndex: z.number().int().nonnegative(),
  content: z.string().min(1),
  contentHash: z.string().min(1),
  embedding: z.array(z.number()).length(1024).nullable(),
  metadata: z.record(z.unknown()),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type ContextChunk = z.infer<typeof ContextChunkSchema>;

export const PreCallBriefSchema = z.object({
  compiledAt: z.coerce.date(),
  summary: z.string(),
  recentDecisions: z.array(z.string()),
  openActionItems: z.array(z.string()),
  keyFacts: z.array(z.string()),
  citedChunkIds: z.array(z.string().uuid()),
  morningNote: z.string().nullable().optional(),
});
export type PreCallBrief = z.infer<typeof PreCallBriefSchema>;

export const MeetingAttendeeSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  responseStatus: z.string().optional(),
});
export type MeetingAttendee = z.infer<typeof MeetingAttendeeSchema>;

export const MeetingSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  calendarEventId: z.string().min(1),
  meetUrl: z.string().url().nullable(),
  title: z.string().min(1),
  description: z.string().nullable(),
  attendees: z.array(MeetingAttendeeSchema),
  scheduledStart: z.coerce.date(),
  scheduledEnd: z.coerce.date(),
  state: MeetingStateSchema,
  version: z.number().int().positive(),
  autoJoin: z.boolean(),
  skipToday: z.boolean(),
  morningNote: z.string().nullable(),
  compiledBriefJson: PreCallBriefSchema.nullable(),
  lastError: z.string().nullable(),
  joinedAt: z.coerce.date().nullable(),
  endedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Meeting = z.infer<typeof MeetingSchema>;

export const TranscriptSegmentSourceSchema = z.enum(['audio', 'chat']);
export type TranscriptSegmentSource = z.infer<typeof TranscriptSegmentSourceSchema>;

export const TranscriptSegmentSchema = z.object({
  id: z.string().uuid(),
  meetingId: z.string().uuid(),
  speakerName: z.string().min(1),
  speakerEmail: z.string().email().nullable(),
  text: z.string(),
  source: TranscriptSegmentSourceSchema,
  startedAtMs: z.number().int().nonnegative(),
  endedAtMs: z.number().int().nonnegative().nullable(),
  isFinal: z.boolean(),
  createdAt: z.coerce.date(),
});
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const ClefAddressedSchema = z.enum(['yes', 'no']);
export type ClefAddressed = z.infer<typeof ClefAddressedSchema>;

export const ClefTierSchema = z.enum([
  'tier1_grounded_fact',
  'tier2_commitment_or_approval',
  'tier3_unknown_or_restricted',
]);
export type ClefTier = z.infer<typeof ClefTierSchema>;

export const ClefChannelSchema = z.enum(['voice', 'meet_chat', 'silent']);
export type ClefChannel = z.infer<typeof ClefChannelSchema>;

export const ClefDecisionSchema = z.object({
  addressed: ClefAddressedSchema,
  confidence: z.number().min(0).max(1),
  tier: ClefTierSchema,
  channel: ClefChannelSchema,
  reason: z.string().optional(),
  probabilities: z.record(z.number()).optional(),
});
export type ClefDecision = z.infer<typeof ClefDecisionSchema>;

export const AgentTurnTierSchema = z.enum([
  'tier1_grounded_fact',
  'tier2_commitment_or_approval',
  'tier3_unknown_or_restricted',
  'whisper',
]);
export type AgentTurnTier = z.infer<typeof AgentTurnTierSchema>;

export const AgentTurnStatusSchema = z.enum([
  'pending',
  'spoken',
  'posted_chat',
  'deferred',
  'interrupted_barge_in',
  'cancelled',
  'silent',
  'failed',
]);
export type AgentTurnStatus = z.infer<typeof AgentTurnStatusSchema>;

export const AgentTurnSchema = z.object({
  id: z.string().uuid(),
  meetingId: z.string().uuid(),
  triggerSegmentId: z.string().uuid().nullable(),
  clefDecisionJson: ClefDecisionSchema.nullable(),
  tier: AgentTurnTierSchema,
  channel: ClefChannelSchema,
  spokenText: z.string().nullable(),
  citedChunkIds: z.array(z.string().uuid()),
  status: AgentTurnStatusSchema,
  userCorrection: z.string().nullable(),
  correctedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
});
export type AgentTurn = z.infer<typeof AgentTurnSchema>;

export const MeetingTopicSchema = z.object({
  title: z.string().min(1),
  timestampMs: z.number().int().nonnegative().optional(),
  summary: z.string(),
});
export type MeetingTopic = z.infer<typeof MeetingTopicSchema>;

export const MeetingDecisionSchema = z.object({
  summary: z.string().min(1),
  owner: z.string().optional(),
  timestampMs: z.number().int().nonnegative().optional(),
});
export type MeetingDecision = z.infer<typeof MeetingDecisionSchema>;

export const DeferredQuestionSchema = z.object({
  question: z.string().min(1),
  askedBy: z.string().optional(),
  timestampMs: z.number().int().nonnegative().optional(),
  turnId: z.string().uuid().optional(),
});
export type DeferredQuestion = z.infer<typeof DeferredQuestionSchema>;

export const MeetingSummarySchema = z.object({
  id: z.string().uuid(),
  meetingId: z.string().uuid(),
  tldr: z.string(),
  topicsJson: z.array(MeetingTopicSchema),
  decisionsJson: z.array(MeetingDecisionSchema),
  deferredQuestionsJson: z.array(DeferredQuestionSchema),
  emailedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type MeetingSummary = z.infer<typeof MeetingSummarySchema>;

export const ActionItemOwnerBucketSchema = z.enum(['kunal', 'team']);
export type ActionItemOwnerBucket = z.infer<typeof ActionItemOwnerBucketSchema>;

export const ActionItemStatusSchema = z.enum(['open', 'done', 'dismissed']);
export type ActionItemStatus = z.infer<typeof ActionItemStatusSchema>;

export const ActionItemSchema = z.object({
  id: z.string().uuid(),
  meetingId: z.string().uuid(),
  ownerBucket: ActionItemOwnerBucketSchema,
  ownerName: z.string().min(1),
  title: z.string().min(1),
  dueHint: z.string().nullable(),
  status: ActionItemStatusSchema,
  sourceQuote: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;

export const LiveMeetingEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state_changed'),
    meetingId: z.string().uuid(),
    fromState: MeetingStateSchema,
    toState: MeetingStateSchema,
    version: z.number().int().positive(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('transcript_segment'),
    meetingId: z.string().uuid(),
    segment: TranscriptSegmentSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('agent_turn'),
    meetingId: z.string().uuid(),
    turn: AgentTurnSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('tier2_approval_requested'),
    meetingId: z.string().uuid(),
    turnId: z.string().uuid(),
    question: z.string().min(1),
    suggestedReply: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('bot_heartbeat'),
    meetingId: z.string().uuid(),
    workerId: z.string().min(1),
    state: MeetingStateSchema,
    ownerPresent: z.boolean(),
    muted: z.boolean(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('bot_error'),
    meetingId: z.string().uuid(),
    code: z.string().min(1),
    message: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
]);
export type LiveMeetingEvent = z.infer<typeof LiveMeetingEventSchema>;

export const BotCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mute'),
    meetingId: z.string().uuid(),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('unmute'),
    meetingId: z.string().uuid(),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('leave'),
    meetingId: z.string().uuid(),
    reason: z.string().max(1000).optional(),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('whisper'),
    meetingId: z.string().uuid(),
    text: z.string().trim().min(1).max(2000),
    channel: z.enum(['voice', 'meet_chat']).default('voice'),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('approve_tier2'),
    meetingId: z.string().uuid(),
    turnId: z.string().uuid(),
    replyText: z.string().trim().min(1).max(2000),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('deny_tier2'),
    meetingId: z.string().uuid(),
    turnId: z.string().uuid(),
    reason: z.string().max(1000).optional(),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
  z.object({
    type: z.literal('dry_run_join'),
    meetingId: z.string().uuid(),
    meetUrl: z.string().url(),
    leaveAfterMs: z.number().int().positive().max(120_000).optional(),
    issuedAt: z.string().datetime(),
    issuedBy: z.string().min(1).max(320),
  }),
]);
export type BotCommand = z.infer<typeof BotCommandSchema>;
