import type {
  ActionItem,
  ActionItemStatus,
  AgentTurn,
  AgentTurnTier,
  BotCommand,
  ClefDecision,
  ContextSourceType,
  DeferredQuestion,
  LiveMeetingEvent,
  MeetingAttendee,
  MeetingDecision,
  MeetingState,
  MeetingTopic,
  OwnerPresencePolicy,
  PreCallBrief,
  SensitivityLevel,
  StyleExample,
  TranscriptSegment,
} from '@pikapi/core';

export type {
  ActionItem,
  ActionItemStatus,
  AgentTurn,
  AgentTurnTier,
  BotCommand,
  ClefDecision,
  ContextSourceType,
  DeferredQuestion,
  LiveMeetingEvent,
  MeetingAttendee,
  MeetingDecision,
  MeetingState,
  MeetingTopic,
  OwnerPresencePolicy,
  PreCallBrief,
  SensitivityLevel,
  StyleExample,
  TranscriptSegment,
};

export const ACTIVE_CALL_STATES: ReadonlySet<MeetingState> = new Set<MeetingState>([
  'JOINING',
  'IN_LOBBY',
  'ACTIVE_LISTENING',
  'SPEAKING',
  'SHADOW_NOTETAKER',
]);

export function isActiveCallState(state: MeetingState): boolean {
  return ACTIVE_CALL_STATES.has(state);
}

export type AdHocJoinMode = 'OBSERVE_ONLY' | 'ASK_TO_SPEAK' | 'AUTO_ANSWER';

export interface AuthSessionResponse {
  authenticated: boolean;
  user: { email: string } | null;
  csrfToken: string | null;
}

export interface LoginResponse {
  authenticated: boolean;
  user: { email: string };
  csrfToken: string;
}

export interface ServiceProbeStatus {
  configured: boolean;
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface DelegateHealthStatus {
  status: 'valid' | 'expired' | 'unknown';
  delegateEmail: string | null;
  lastCheckedAt: string | null;
  url?: string;
  redirectUrl?: string;
  reason?: string;
}

export interface ActiveBotStatus {
  workerId: string;
  meetingId: string;
  title: string;
  startedAt: string;
}

export interface DelegateConnectivityReport {
  redis: ServiceProbeStatus;
  verloc: ServiceProbeStatus;
  deepgram: ServiceProbeStatus;
  fishAudio: ServiceProbeStatus;
}

export interface DelegateHealthResponse {
  delegate: DelegateHealthStatus;
  activeBot: ActiveBotStatus | null;
  connectivity: DelegateConnectivityReport | null;
  checkedAt: string;
}

export interface ReAuthPortalStatus {
  active: boolean;
  url: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  display?: string;
  wsPort?: number;
  reason?: string;
}

export interface DryRunResult {
  queued: boolean;
  jobId: string;
  meetUrl: string;
  leaveAfterMs: number;
  sendTestChat: boolean;
}

export interface DryRunMeetReport {
  ok: boolean;
  meetUrl: string;
  meetingId?: string;
  joined: boolean;
  admitted: boolean;
  lobbyWaiting: boolean;
  lobbyDenied: boolean;
  chatPosted: boolean;
  audioInBytes: number;
  participantsCount: number;
  durationMs: number;
  error?: string;
}

export interface DryRunJobStatus {
  jobId: string;
  state: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'unknown';
  meetUrl?: string;
  report: DryRunMeetReport | null;
  failedReason?: string;
}

export interface JoinMeetNowInput {
  meetUrl: string;
  title?: string;
  mode?: AdHocJoinMode;
}

export interface JoinMeetNowResponse {
  ok: boolean;
  meetingId: string;
  jobId: string;
  meetUrl: string;
  status: MeetingState;
  title?: string;
  mode?: AdHocJoinMode;
}

export interface JoinMeetingResponse {
  ok: boolean;
  meetingId: string;
  jobId: string;
  status?: MeetingState;
}

export interface RetryMeetingResponse {
  ok: boolean;
  meetingId: string;
  status: MeetingState;
  briefCompiled?: boolean;
}

export interface GoogleOAuthStatus {
  connected: boolean;
  provider: string;
  scopes: string[];
  expiresAt: string | null;
  needsAuth: boolean;
  delegateEmail: string | null;
}

export interface GoogleConnectResponse {
  authUrl: string;
  state: string;
}

export interface BriefPreview {
  compiledAt: string;
  summary: string;
  recentDecisionsCount: number;
  openActionItemsCount: number;
  keyFactsCount: number;
}

export interface MeetingItem {
  id: string;
  userId: string;
  calendarEventId: string;
  meetUrl: string | null;
  title: string;
  description: string | null;
  attendees?: MeetingAttendee[];
  attendeesJson?: MeetingAttendee[];
  scheduledStart: string;
  scheduledEnd: string;
  state: MeetingState;
  version: number;
  autoJoin: boolean;
  skipToday: boolean;
  morningNote: string | null;
  briefPreview?: BriefPreview | null;
  compiledBriefJson: PreCallBrief | null;
  lastError: string | null;
  joinedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingListResponse {
  meetings: MeetingItem[];
}

export interface MeetingResponse {
  meeting: MeetingItem;
}

export interface PatchMeetingSettingsInput {
  autoJoin?: boolean;
  skipToday?: boolean;
  morningNote?: string | null;
}

export interface CalendarSyncResponse {
  syncedCount: number;
  createdCount: number;
  updatedCount: number;
  cancelledCount: number;
  delegateInvitedCount: number;
  delegateInviteWarnings: number;
  meetings: MeetingItem[];
}

export interface WorkspaceAllowlistsResponse {
  gmailAllowlist: string[];
  driveAllowlist: string[];
}

export interface SourceSyncStats {
  allowlistCount: number;
  fetchedCount: number;
  indexedCount: number;
  unchangedCount: number;
  excludedCount: number;
  failedCount: number;
  embeddedChunks: number;
  reusedChunks: number;
}

export interface WorkspaceContextSyncResponse {
  userId: string;
  gmail: SourceSyncStats;
  drive: SourceSyncStats;
}

export interface MeetingSummaryItem {
  id: string;
  meetingId: string;
  tldr: string;
  topicsJson: MeetingTopic[];
  decisionsJson: MeetingDecision[];
  deferredQuestionsJson: DeferredQuestion[];
  emailedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingDetailsResponse {
  meeting: MeetingItem;
  summary: MeetingSummaryItem | null;
  actionItems: {
    kunal: ActionItem[];
    team: ActionItem[];
    all: ActionItem[];
  };
  agentTurns: AgentTurn[];
  transcriptSegments: TranscriptSegment[];
  deferredQuestions: DeferredQuestion[];
}

export interface SynthesizeMeetingResponse {
  meeting: MeetingItem;
  summary: MeetingSummaryItem;
  actionItems: {
    kunal: ActionItem[];
    team: ActionItem[];
    all: ActionItem[];
  };
  agentReplyAuditSummary: string | null;
  emailed: boolean;
  alreadyReady: boolean;
  indexedDocumentsCount: number;
  indexedChunksCount: number;
}

export interface MeetingCitation {
  meetingId: string;
  meetingTitle?: string;
  speakerName?: string;
  timestampMs?: number;
  quote: string;
  chunkId?: string;
}

export interface MeetingQAResponse {
  meetingId?: string;
  question: string;
  answer: string;
  citations: MeetingCitation[];
}

export interface ContextDocumentItem {
  id: string;
  userId: string;
  sourceType: ContextSourceType;
  sourceId: string;
  title: string;
  sensitivity: SensitivityLevel;
  metadataJson?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  syncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CorrectTurnResponse {
  turn: AgentTurn;
  document: ContextDocumentItem;
  chunksCount: number;
}

export interface PersonaProfile {
  id: string | null;
  userId: string;
  roleSummary: string;
  currentFocus: string;
  styleGuide: string;
  styleExamples: StyleExample[];
  neverDiscloseRules: string[];
  voiceId: string | null;
  gmailAllowlist: string[];
  driveAllowlist: string[];
  ownerPresencePolicy: OwnerPresencePolicy;
  dailyAutoJoinDefault: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PersonaUpdateInput {
  roleSummary?: string;
  currentFocus?: string;
  styleGuide?: string;
  styleExamples?: StyleExample[];
  neverDiscloseRules?: string[];
  voiceId?: string | null;
  gmailAllowlist?: string[];
  driveAllowlist?: string[];
  ownerPresencePolicy?: OwnerPresencePolicy;
  dailyAutoJoinDefault?: boolean;
}

export interface DailyNoteResponse {
  persona: PersonaProfile;
  document: ContextDocumentItem;
  chunksCount: number;
  embeddedCount: number;
  reusedCount: number;
}

export interface ContextSearchResultItem {
  chunkId: string;
  documentId: string;
  sourceType: ContextSourceType;
  sourceId: string;
  sensitivity: SensitivityLevel;
  chunkIndex: number;
  content: string;
  metadata: Record<string, unknown>;
  rrfScore: number;
  vectorRank: number | null;
  bm25Rank: number | null;
}

export interface ContextSearchResponse {
  results: ContextSearchResultItem[];
  droppedRestrictedCount: number;
  redactedRulesMatched: string[];
}

export interface LiveSnapshotEvent {
  meeting: {
    id: string;
    title: string;
    state: MeetingState;
    version: number;
    meetUrl: string | null;
    scheduledStart: string;
    scheduledEnd: string;
    joinedAt: string | null;
    endedAt: string | null;
  };
  segments: TranscriptSegment[];
  turns: AgentTurn[];
  timestamp: string;
}

export type BotCommandPayload =
  | { type: 'mute' }
  | { type: 'unmute' }
  | { type: 'leave'; reason?: string }
  | { type: 'whisper'; text: string; channel: 'voice' | 'meet_chat' }
  | { type: 'approve_tier2'; turnId: string; replyText: string }
  | { type: 'deny_tier2'; turnId: string; reason?: string };

export const FISH_AUDIO_VOICE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  description: string;
}> = [
  {
    id: 'kunal-default',
    label: 'Custom Cloned Voice (Env Default)',
    description: 'Uses FISH_AUDIO_VOICE_ID configured on the host server',
  },
  {
    id: '802e3bc2b27e49c2995d23ef70e6ac89',
    label: 'Calm Engineering Lead (Neutral)',
    description: 'Crisp, measured pacing ideal for daily standups',
  },
  {
    id: 'e58b0d7efca34eb38d5c4985e378abcb',
    label: 'Warm Product & Tech (Conversational)',
    description: 'Natural cadence for cross-functional discussions',
  },
  {
    id: 'b545c585f631496c91481529104e83e2',
    label: 'Focused Executive Brief (Direct)',
    description: 'Short, assertive responses for rapid status updates',
  },
];

export function getMeetingAttendees(meeting: MeetingItem): MeetingAttendee[] {
  return meeting.attendees ?? meeting.attendeesJson ?? [];
}

export function formatOffsetMs(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatTimeRange(startIso: string, endIso: string): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime())) return startIso;
  const dateFmt = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const timeFmt = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  if (Number.isNaN(end.getTime())) {
    return `${dateFmt.format(start)} · ${timeFmt.format(start)}`;
  }
  return `${dateFmt.format(start)} · ${timeFmt.format(start)} – ${timeFmt.format(end)}`;
}

export function isDailyElevenAmMeeting(meeting: MeetingItem): boolean {
  const titleLower = meeting.title.toLowerCase();
  if (titleLower.includes('11:00') || titleLower.includes('11am') || titleLower.includes('11 am')) {
    return true;
  }
  const start = new Date(meeting.scheduledStart);
  if (!Number.isNaN(start.getTime())) {
    const localHour = start.getHours();
    const utcHour = start.getUTCHours();
    if (localHour === 11 || utcHour === 11) {
      return true;
    }
  }
  return titleLower.includes('daily') || titleLower.includes('standup');
}
