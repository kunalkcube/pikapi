'use client';

import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  MessageSquare,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  Terminal,
  UserCheck,
  Volume2,
  X,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MeetingStateBadge, TierBadge } from '@/components/StatusBadges';
import { apiClient } from '@/lib/api-client';
import {
  formatOffsetMs,
  isActiveCallState,
  type AgentTurn,
  type BotCommandPayload,
  type LiveMeetingEvent,
  type LiveSnapshotEvent,
  type MeetingState,
  type PreCallBrief,
  type TranscriptSegment,
} from '@/lib/types';
import { formatSafeTime, isSafeHttpUrl } from '@/lib/validation';

interface PendingTier2Prompt {
  turnId: string;
  question: string;
  suggestedReply: string;
  timestamp: string;
}

interface LiveCockpitViewProps {
  meetingId: string;
}

const MAX_SSE_RECONNECT_ATTEMPTS = 5;
const BASE_SSE_RECONNECT_MS = 2_000;
const MAX_SSE_RECONNECT_MS = 30_000;
const HEARTBEAT_STALE_THRESHOLD_MS = 20_000;
const LEAVE_CONFIRM_TIMEOUT_MS = 5_000;
const AUTO_SCROLL_THRESHOLD_PX = 80;

function dedupeAndSortSegments(items: TranscriptSegment[]): TranscriptSegment[] {
  const byId = new Map<string, TranscriptSegment>();
  for (const seg of items) {
    byId.set(seg.id, seg);
  }
  return [...byId.values()].sort((a, b) => a.startedAtMs - b.startedAtMs);
}

function dedupeTurns(items: AgentTurn[]): AgentTurn[] {
  const byId = new Map<string, AgentTurn>();
  for (const turn of items) {
    byId.set(turn.id, turn);
  }
  return [...byId.values()];
}

export function LiveCockpitView({ meetingId }: LiveCockpitViewProps) {
  const [title, setTitle] = useState('Live Meeting Cockpit');
  const [meetingState, setMeetingState] = useState<MeetingState | null>(null);
  const [meetUrl, setMeetUrl] = useState<string | null>(null);
  const [joinedAt, setJoinedAt] = useState<string | null>(null);
  const [preCallBrief, setPreCallBrief] = useState<PreCallBrief | null>(null);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [turns, setTurns] = useState<AgentTurn[]>([]);

  const [sseStatus, setSseStatus] = useState<
    'connecting' | 'connected' | 'reconnecting' | 'disconnected'
  >('connecting');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [muted, setMuted] = useState(false);
  const [ownerPresent, setOwnerPresent] = useState(false);
  const [workerId, setWorkerId] = useState<string | null>(null);
  const [lastHeartbeatAt, setLastHeartbeatAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [botError, setBotError] = useState<{ code: string; message: string } | null>(null);

  // Deduplicated Tier-2 queue + per-turn edited drafts
  const [pendingTier2List, setPendingTier2List] = useState<PendingTier2Prompt[]>([]);
  const [tier2Drafts, setTier2Drafts] = useState<Record<string, string>>({});

  // Whisper & command state
  const [whisperText, setWhisperText] = useState('');
  const [whisperChannel, setWhisperChannel] = useState<'voice' | 'meet_chat'>('voice');
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [pendingCommandType, setPendingCommandType] = useState<BotCommandPayload['type'] | null>(
    null,
  );
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const [briefCollapsed, setBriefCollapsed] = useState(false);

  // Smart auto-scroll tracking
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const timelineEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [unseenUpdates, setUnseenUpdates] = useState(0);
  const prevItemCountRef = useRef(0);
  const leaveConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sendingCommand = pendingCommandType !== null;

  // Reset meeting-scoped state cleanly when switching meetingId
  useEffect(() => {
    setTitle('Live Meeting Cockpit');
    setMeetingState(null);
    setMeetUrl(null);
    setJoinedAt(null);
    setPreCallBrief(null);
    setSegments([]);
    setTurns([]);
    setMuted(false);
    setOwnerPresent(false);
    setWorkerId(null);
    setLastHeartbeatAt(null);
    setBotError(null);
    setPendingTier2List([]);
    setTier2Drafts({});
    setCommandFeedback(null);
    setCommandError(null);
    setConfirmingLeave(false);
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnseenUpdates(0);
    prevItemCountRef.current = 0;
  }, [meetingId]);

  // Optionally load pre-call brief for grounding context panel
  useEffect(() => {
    let active = true;
    apiClient
      .getMeeting(meetingId)
      .then((res) => {
        if (!active) return;
        if (res?.meeting?.compiledBriefJson) {
          setPreCallBrief(res.meeting.compiledBriefJson);
        }
      })
      .catch(() => {
        // Pre-call brief is optional in live cockpit
      });
    return () => {
      active = false;
    };
  }, [meetingId]);

  // Clean up leave confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (leaveConfirmTimerRef.current) {
        clearTimeout(leaveConfirmTimerRef.current);
      }
    };
  }, []);

  // Periodic clock for elapsed timer & heartbeat staleness badge
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveFailures = 0;

    const connect = () => {
      if (!active) return;
      setSseStatus((prev) => (prev === 'connected' ? 'reconnecting' : 'connecting'));
      source = apiClient.createMeetingEventSource(meetingId);

      source.addEventListener('open', () => {
        if (!active) return;
        consecutiveFailures = 0;
        setSseStatus('connected');
      });

      source.addEventListener('snapshot', (ev) => {
        if (!active) return;
        try {
          const data = JSON.parse((ev as MessageEvent<string>).data) as LiveSnapshotEvent;
          consecutiveFailures = 0;
          setTitle(data.meeting.title);
          setMeetingState(data.meeting.state);
          setMeetUrl(data.meeting.meetUrl);
          setJoinedAt(data.meeting.joinedAt);
          setSegments(dedupeAndSortSegments(data.segments));
          setTurns(dedupeTurns(data.turns));
          setOwnerPresent(data.meeting.state === 'SHADOW_NOTETAKER');
          setSseStatus('connected');
        } catch {
          // ignore malformed snapshot
        }
      });

      const handleLiveEvent = (rawData: string) => {
        if (!active) return;
        try {
          const event = JSON.parse(rawData) as LiveMeetingEvent;
          switch (event.type) {
            case 'state_changed':
              setMeetingState(event.toState);
              if (event.toState === 'SHADOW_NOTETAKER') {
                setOwnerPresent(true);
              }
              break;
            case 'transcript_segment':
              setSegments((prev) => {
                const idx = prev.findIndex((s) => s.id === event.segment.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = event.segment;
                  return next.sort((a, b) => a.startedAtMs - b.startedAtMs);
                }
                return [...prev, event.segment].sort((a, b) => a.startedAtMs - b.startedAtMs);
              });
              break;
            case 'agent_turn':
              setTurns((prev) => {
                const idx = prev.findIndex((t) => t.id === event.turn.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = event.turn;
                  return next;
                }
                return [...prev, event.turn];
              });
              if (event.turn.status !== 'deferred' && event.turn.status !== 'pending') {
                setPendingTier2List((prev) => prev.filter((item) => item.turnId !== event.turn.id));
              }
              break;
            case 'tier2_approval_requested':
              setPendingTier2List((prev) => {
                if (prev.some((item) => item.turnId === event.turnId)) {
                  return prev;
                }
                return [
                  ...prev,
                  {
                    turnId: event.turnId,
                    question: event.question,
                    suggestedReply: event.suggestedReply,
                    timestamp: event.timestamp,
                  },
                ];
              });
              setTier2Drafts((prev) => {
                if (prev[event.turnId] !== undefined) return prev;
                return { ...prev, [event.turnId]: event.suggestedReply };
              });
              break;
            case 'bot_heartbeat':
              setMeetingState(event.state);
              setOwnerPresent(event.ownerPresent);
              setMuted(event.muted);
              setWorkerId(event.workerId);
              setLastHeartbeatAt(event.timestamp);
              setNowMs(Date.now());
              break;
            case 'bot_error':
              setBotError({ code: event.code, message: event.message });
              break;
          }
        } catch {
          // ignore malformed event
        }
      };

      const eventTypes: LiveMeetingEvent['type'][] = [
        'state_changed',
        'transcript_segment',
        'agent_turn',
        'tier2_approval_requested',
        'bot_heartbeat',
        'bot_error',
      ];
      for (const type of eventTypes) {
        source.addEventListener(type, (ev) => {
          handleLiveEvent((ev as MessageEvent<string>).data);
        });
      }

      source.onerror = () => {
        if (!active) return;
        source?.close();
        source = null;
        consecutiveFailures += 1;
        if (consecutiveFailures > MAX_SSE_RECONNECT_ATTEMPTS) {
          setSseStatus('disconnected');
          return;
        }
        setSseStatus('reconnecting');
        const delayMs = Math.min(
          BASE_SSE_RECONNECT_MS * 2 ** (consecutiveFailures - 1),
          MAX_SSE_RECONNECT_MS,
        );
        reconnectTimer = setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      source?.close();
    };
  }, [meetingId, reconnectNonce]);

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    setIsNearBottom(nearBottom);
    if (nearBottom) {
      setUnseenUpdates(0);
    }
  }, []);

  const scrollToLatest = useCallback(() => {
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnseenUpdates(0);
    timelineEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const totalCount = segments.length + turns.length;
    if (totalCount === 0) {
      prevItemCountRef.current = 0;
      return;
    }
    const delta = Math.max(0, totalCount - prevItemCountRef.current);
    prevItemCountRef.current = totalCount;

    if (isNearBottomRef.current) {
      timelineEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
    } else if (delta > 0) {
      setUnseenUpdates((prev) => prev + delta);
    }
  }, [segments.length, turns.length]);

  const turnsByTriggerId = useMemo(() => {
    const map = new Map<string, AgentTurn[]>();
    for (const turn of turns) {
      if (!turn.triggerSegmentId) continue;
      const existing = map.get(turn.triggerSegmentId) ?? [];
      existing.push(turn);
      map.set(turn.triggerSegmentId, existing);
    }
    return map;
  }, [turns]);

  const standaloneTurns = useMemo(() => {
    const segmentIds = new Set(segments.map((s) => s.id));
    return turns.filter((t) => !t.triggerSegmentId || !segmentIds.has(t.triggerSegmentId));
  }, [segments, turns]);

  const heartbeatAgeMs = useMemo(() => {
    if (!lastHeartbeatAt) return null;
    const parsed = new Date(lastHeartbeatAt).getTime();
    if (Number.isNaN(parsed)) return null;
    return Math.max(0, nowMs - parsed);
  }, [lastHeartbeatAt, nowMs]);

  const elapsedMs = useMemo(() => {
    if (!joinedAt) return null;
    const started = new Date(joinedAt).getTime();
    if (Number.isNaN(started)) return null;
    return Math.max(0, nowMs - started);
  }, [joinedAt, nowMs]);

  const isHeartbeatStale =
    meetingState !== null &&
    isActiveCallState(meetingState) &&
    heartbeatAgeMs !== null &&
    heartbeatAgeMs > HEARTBEAT_STALE_THRESHOLD_MS;

  const sendCommand = async (
    payload: BotCommandPayload,
    feedbackLabel: string,
  ): Promise<boolean> => {
    setPendingCommandType(payload.type);
    setCommandError(null);
    setCommandFeedback(null);
    try {
      await apiClient.sendBotCommand(meetingId, payload);
      setCommandFeedback(feedbackLabel);
      if (payload.type === 'mute') setMuted(true);
      if (payload.type === 'unmute') setMuted(false);
      return true;
    } catch (err) {
      setCommandError(err instanceof Error ? err.message : 'Failed to send bot command');
      return false;
    } finally {
      setPendingCommandType(null);
    }
  };

  const handleLeaveClick = async () => {
    if (!confirmingLeave) {
      setConfirmingLeave(true);
      if (leaveConfirmTimerRef.current) clearTimeout(leaveConfirmTimerRef.current);
      leaveConfirmTimerRef.current = setTimeout(() => {
        setConfirmingLeave(false);
      }, LEAVE_CONFIRM_TIMEOUT_MS);
      return;
    }

    if (leaveConfirmTimerRef.current) {
      clearTimeout(leaveConfirmTimerRef.current);
      leaveConfirmTimerRef.current = null;
    }
    setConfirmingLeave(false);
    await sendCommand(
      { type: 'leave', reason: 'Owner clicked Leave Call in Live Cockpit' },
      'Leave Call command sent to delegate',
    );
  };

  const cancelLeaveConfirm = () => {
    if (leaveConfirmTimerRef.current) {
      clearTimeout(leaveConfirmTimerRef.current);
      leaveConfirmTimerRef.current = null;
    }
    setConfirmingLeave(false);
  };

  const submitWhisper = async () => {
    const text = whisperText.trim();
    if (!text || sendingCommand) return;
    const ok = await sendCommand(
      { type: 'whisper', text, channel: whisperChannel },
      `Whisper sent via ${whisperChannel === 'voice' ? 'Voice' : 'Meet Chat'}`,
    );
    if (ok) {
      setWhisperText('');
    }
  };

  const handleWhisperSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitWhisper();
  };

  const handleApproveTier2 = async (prompt: PendingTier2Prompt) => {
    const replyText = (tier2Drafts[prompt.turnId] ?? prompt.suggestedReply).trim();
    if (!replyText || sendingCommand) return;
    const ok = await sendCommand(
      { type: 'approve_tier2', turnId: prompt.turnId, replyText },
      'Tier-2 reply approved and queued for speech',
    );
    if (ok) {
      setPendingTier2List((prev) => prev.filter((item) => item.turnId !== prompt.turnId));
      setTier2Drafts((prev) => {
        const next = { ...prev };
        delete next[prompt.turnId];
        return next;
      });
    }
  };

  const handleDenyTier2 = async (prompt: PendingTier2Prompt) => {
    if (sendingCommand) return;
    const ok = await sendCommand(
      { type: 'deny_tier2', turnId: prompt.turnId, reason: 'Dismissed from live cockpit' },
      'Tier-2 prompt dismissed — stayed deferred',
    );
    if (ok) {
      setPendingTier2List((prev) => prev.filter((item) => item.turnId !== prompt.turnId));
      setTier2Drafts((prev) => {
        const next = { ...prev };
        delete next[prompt.turnId];
        return next;
      });
    }
  };

  const safeMeetUrl = meetUrl && isSafeHttpUrl(meetUrl) ? meetUrl : null;
  const formattedHeartbeatTime = formatSafeTime(lastHeartbeatAt);

  return (
    <div className="space-y-5">
      {/* Top Telemetry & Operator Kill-Switch Bar */}
      <section className="rounded-[2px] border border-[#222222] bg-[#181818] p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-0.5 font-mono text-[11px] font-medium ${
                  sseStatus === 'connected'
                    ? 'border-[#333333] bg-[#202020] text-white'
                    : sseStatus === 'disconnected'
                      ? 'border-[#e5484d]/30 bg-[#181818] text-[#e5484d]'
                      : 'border-[#c99738]/35 bg-[#181818] text-[#c99738]'
                }`}
              >
                <Radio
                  className={`h-3 w-3 ${sseStatus === 'connected' ? 'animate-pulse text-[#4d6bff]' : sseStatus === 'disconnected' ? 'text-[#e5484d]' : 'animate-pulse text-[#c99738]'}`}
                  aria-hidden="true"
                />
                {sseStatus === 'connected'
                  ? 'Live Stream Connected'
                  : sseStatus === 'reconnecting'
                    ? 'Reconnecting SSE…'
                    : sseStatus === 'disconnected'
                      ? 'Stream Disconnected'
                      : 'Connecting SSE…'}
              </span>

              {meetingState ? (
                <MeetingStateBadge state={meetingState} />
              ) : (
                <span className="inline-flex items-center rounded-[2px] border border-[#333333] bg-[#222222] px-2 py-0.5 text-[11px] font-medium text-[#a8a8a8]">
                  Connecting…
                </span>
              )}

              {ownerPresent ? (
                <span className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-2 py-0.5 text-[11px] font-medium text-white">
                  <UserCheck className="h-3 w-3 text-[#4d6bff]" aria-hidden="true" />
                  Kunal in call — Silent Notetaker
                </span>
              ) : null}

              {isHeartbeatStale && heartbeatAgeMs !== null ? (
                <span
                  role="status"
                  className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 font-mono text-[11px] font-medium text-[#c99738]"
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  Heartbeat stale ({Math.floor(heartbeatAgeMs / 1000)}s ago)
                </span>
              ) : null}
            </div>

            <h1 className="break-words text-2xl font-medium tracking-[-0.02em] text-white">
              {title}
            </h1>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[11px] text-[#888888]">
              {elapsedMs !== null ? (
                <span className="inline-flex items-center gap-1 text-white">
                  <Clock className="h-3 w-3 text-[#888888]" aria-hidden="true" />
                  {formatOffsetMs(elapsedMs)}
                </span>
              ) : null}
              {workerId ? <span>worker={workerId}</span> : null}
              {formattedHeartbeatTime ? <span>heartbeat={formattedHeartbeatTime}</span> : null}
              {safeMeetUrl ? (
                <a
                  href={safeMeetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-sans text-xs text-[#a8a8a8] underline underline-offset-4 hover:text-white"
                >
                  Open Google Meet
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ) : null}
              <Link
                href={`/meetings/${meetingId}`}
                className="font-sans text-xs text-[#a8a8a8] underline underline-offset-4 hover:text-white"
              >
                View Meeting Details
              </Link>
            </div>
          </div>

          {/* Instant Kill-Switch Toolbar */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={sendingCommand}
              aria-pressed={muted}
              onClick={() =>
                void sendCommand(
                  { type: muted ? 'unmute' : 'mute' },
                  muted ? 'Agent unmuted' : 'Agent muted & speech flushed',
                )
              }
              className={`inline-flex h-10 items-center gap-2 rounded-[2px] border px-4 text-xs font-medium transition-colors disabled:opacity-50 ${
                muted
                  ? 'border-[#c99738]/40 bg-[#181818] text-[#c99738] hover:bg-[#222222]'
                  : 'border-[#333333] bg-[#222222] text-white hover:bg-[#2a2a2a]'
              }`}
            >
              {muted ? (
                <Mic className="h-4 w-4 text-[#c99738]" aria-hidden="true" />
              ) : (
                <MicOff className="h-4 w-4 text-[#a8a8a8]" aria-hidden="true" />
              )}
              {pendingCommandType === 'mute'
                ? 'Muting…'
                : pendingCommandType === 'unmute'
                  ? 'Unmuting…'
                  : muted
                    ? 'Unmute Agent'
                    : 'Mute Agent'}
            </button>

            {confirmingLeave ? (
              <div className="inline-flex h-10 items-center gap-1.5 rounded-[2px] border border-[#e5484d]/60 bg-[#0f0f0f] px-1.5">
                <button
                  type="button"
                  disabled={sendingCommand}
                  onClick={() => void handleLeaveClick()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[2px] bg-[#e5484d] px-3 text-xs font-medium text-white hover:bg-[#eb5e62] disabled:opacity-50"
                >
                  <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
                  {pendingCommandType === 'leave' ? 'Leaving…' : 'Confirm Leave'}
                </button>
                <button
                  type="button"
                  disabled={sendingCommand}
                  onClick={cancelLeaveConfirm}
                  className="h-7 rounded-[2px] px-2.5 text-xs font-medium text-[#a8a8a8] hover:bg-[#222222] hover:text-white disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={sendingCommand}
                onClick={() => void handleLeaveClick()}
                className="inline-flex h-10 items-center gap-2 rounded-[2px] border border-[#e5484d]/35 bg-[#181818] px-4 text-xs font-medium text-[#e5484d] transition-colors hover:bg-[#e5484d] hover:text-white disabled:opacity-50"
              >
                <PhoneOff className="h-4 w-4" aria-hidden="true" />
                {pendingCommandType === 'leave' ? 'Leaving…' : 'Leave Call'}
              </button>
            )}
          </div>
        </div>

        {/* Status / Alert Strips */}
        {sseStatus === 'disconnected' ? (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/40 bg-[#0f0f0f] px-3.5 py-2.5 text-xs text-[#e5484d]"
          >
            <span>
              Live event stream disconnected after {MAX_SSE_RECONNECT_ATTEMPTS} reconnect attempts.
              Verify your session or meeting ID and retry.
            </span>
            <button
              type="button"
              onClick={() => setReconnectNonce((n) => n + 1)}
              className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-2.5 text-xs font-medium text-white hover:bg-[#2a2a2a]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Reconnect Stream
            </button>
          </div>
        ) : null}

        {meetingState === 'IN_LOBBY' ? (
          <div className="mt-4 flex items-center gap-2 rounded-[2px] border border-[#c99738]/40 bg-[#0f0f0f] px-3.5 py-2.5 text-xs text-[#c99738]">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Delegate is waiting in the Google Meet lobby for host admission.
          </div>
        ) : null}

        {botError ? (
          <div
            role="alert"
            className="mt-4 flex items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/40 bg-[#0f0f0f] px-3.5 py-2.5 text-xs text-[#e5484d]"
          >
            <div className="flex items-center gap-2 break-words font-mono">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <strong>{botError.code}:</strong> {botError.message}
              </span>
            </div>
            <button
              type="button"
              aria-label="Dismiss bot error"
              onClick={() => setBotError(null)}
              className="rounded-[2px] p-1 text-[#e5484d] hover:bg-[#222222]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {commandFeedback ? (
          <div
            role="status"
            className="mt-4 flex items-center justify-between gap-2 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3.5 py-2 text-xs text-white"
          >
            <span className="flex items-center gap-2 font-mono">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#4d6bff]" aria-hidden="true" />
              {commandFeedback}
            </span>
            <button
              type="button"
              aria-label="Dismiss status message"
              onClick={() => setCommandFeedback(null)}
              className="rounded-[2px] p-1 text-[#a8a8a8] hover:bg-[#222222] hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {commandError ? (
          <div
            role="alert"
            className="mt-4 flex items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/40 bg-[#0f0f0f] px-3.5 py-2 text-xs text-[#e5484d]"
          >
            <span className="break-words">{commandError}</span>
            <button
              type="button"
              aria-label="Dismiss command error"
              onClick={() => setCommandError(null)}
              className="rounded-[2px] p-1 text-[#e5484d] hover:bg-[#222222]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
      </section>

      {/* Primary Split Console */}
      <div className="grid gap-5 lg:grid-cols-12">
        {/* Left/Main Pane: Recessed #000000 Live Transcript Stream */}
        <section className="flex flex-col overflow-hidden rounded-[2px] border border-[#222222] bg-[#000000] lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] bg-[#181818] px-4 py-3">
            <div className="flex items-center gap-2.5">
              <Terminal className="h-3.5 w-3.5 text-[#888888]" aria-hidden="true" />
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-white">
                Live Diarized Transcript ({segments.length})
              </h2>
            </div>
            <div className="flex items-center gap-2.5">
              {!isNearBottom ? (
                <button
                  type="button"
                  onClick={scrollToLatest}
                  className="inline-flex items-center gap-1 rounded-[2px] bg-[#0007cd] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#0c14e6]"
                >
                  <ArrowDown className="h-3 w-3" aria-hidden="true" />
                  Jump to latest{unseenUpdates > 0 ? ` (${unseenUpdates} new)` : ''}
                </button>
              ) : (
                <span className="font-mono text-[11px] text-[#a8a8a8]">AUTO-SCROLL ON</span>
              )}
              <span className="font-mono text-[11px] text-[#888888]">
                {turns.length} eval{turns.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>

          <div
            ref={transcriptContainerRef}
            onScroll={handleTranscriptScroll}
            data-testid="live-transcript-scroll"
            className="h-[580px] space-y-3 overflow-y-auto bg-[#000000] p-4"
          >
            {segments.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center font-mono text-xs text-[#666666]">
                <span className="h-2 w-2 animate-pulse rounded-[1px] bg-[#4d6bff]" />
                <span>Waiting for Deepgram diarized utterances or Meet chat messages…</span>
              </div>
            ) : (
              segments.map((seg) => {
                const matchedTurns = turnsByTriggerId.get(seg.id) ?? [];
                return (
                  <div key={seg.id} className="space-y-2">
                    <div
                      className={`rounded-[2px] border px-3.5 py-2.5 ${
                        seg.isFinal
                          ? 'border-[#1a1a1a] bg-[#0f0f0f]'
                          : 'border-dashed border-[#333333] bg-[#0f0f0f]/60 opacity-80'
                      }`}
                    >
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-[#666666]">
                            [{formatOffsetMs(seg.startedAtMs)}]
                          </span>
                          <span className="font-medium text-white">{seg.speakerName}</span>
                          <span className="rounded-[2px] border border-[#222222] bg-[#181818] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#888888]">
                            {seg.source}
                          </span>
                          {!seg.isFinal ? (
                            <span className="font-mono text-[10px] uppercase text-[#c99738]">
                              interim
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <p className="break-words text-sm leading-relaxed text-[#d4d4d4]">
                        {seg.text}
                      </p>
                    </div>

                    {matchedTurns.map((turn) => (
                      <AgentTurnCard key={turn.id} turn={turn} />
                    ))}
                  </div>
                );
              })
            )}
            <div ref={timelineEndRef} />
          </div>
        </section>

        {/* Right Rail: Approval Queue + Whisper Console + Grounding Context */}
        <aside className="space-y-4 lg:col-span-4">
          {/* 1. Tier-2 Commitment Approval Queue (High-Visibility Pinned Top) */}
          {pendingTier2List.map((prompt) => {
            const draftValue = tier2Drafts[prompt.turnId] ?? prompt.suggestedReply;
            const promptTime = formatSafeTime(prompt.timestamp);
            const inputId = `tier2-reply-input-${prompt.turnId}`;
            return (
              <section
                key={prompt.turnId}
                aria-label="Tier 2 Commitment Approval"
                className="rounded-[2px] border border-[#c99738]/60 bg-[#181818] p-4"
              >
                <div className="flex items-start justify-between gap-2 border-b border-[#222222] pb-3">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#c99738]">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Tier-2 Commitment Approval Requested
                  </div>
                  {promptTime ? (
                    <span className="shrink-0 font-mono text-[11px] text-[#888888]">
                      {promptTime}
                    </span>
                  ) : null}
                </div>

                <p className="mt-3 break-words text-xs leading-relaxed text-white">
                  <span className="text-[#888888]">Question: </span>“{prompt.question}”
                </p>

                <div className="mt-3">
                  <label
                    htmlFor={inputId}
                    className="mb-1.5 block text-[11px] font-medium text-[#a8a8a8]"
                  >
                    Editable Suggested Reply
                  </label>
                  <textarea
                    id={inputId}
                    rows={3}
                    value={draftValue}
                    onChange={(e) =>
                      setTier2Drafts((prev) => ({
                        ...prev,
                        [prompt.turnId]: e.target.value,
                      }))
                    }
                    className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white focus:border-[#c99738] focus:outline-none"
                  />
                </div>

                <div className="mt-3 flex flex-col gap-2">
                  <button
                    type="button"
                    disabled={sendingCommand || !draftValue.trim()}
                    onClick={() => void handleApproveTier2(prompt)}
                    className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3.5 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {pendingCommandType === 'approve_tier2'
                      ? 'Approving…'
                      : 'Approve & Speak Reply'}
                  </button>
                  <button
                    type="button"
                    disabled={sendingCommand}
                    onClick={() => void handleDenyTier2(prompt)}
                    className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-[#a8a8a8] hover:bg-[#2a2a2a] hover:text-white disabled:opacity-50"
                  >
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    {pendingCommandType === 'deny_tier2'
                      ? 'Dismissing…'
                      : 'Dismiss / Stay Deferred'}
                  </button>
                </div>
              </section>
            );
          })}

          {/* 2. Whisper / Direct Instruction Console */}
          <section className="rounded-[2px] border border-[#222222] bg-[#181818] p-4">
            <div className="flex items-center justify-between border-b border-[#222222] pb-3">
              <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-white">
                <MessageSquare className="h-3.5 w-3.5 text-[#888888]" aria-hidden="true" />
                Whisper Instruction
              </h2>
              <span className="font-mono text-[10px] text-[#666666]">DIRECT OVERRIDE</span>
            </div>
            <p className="mt-2.5 text-xs leading-relaxed text-[#888888]">
              Instruct Pikapi to speak aloud in your style or post directly in Google Meet chat.
            </p>
            <form onSubmit={(e) => void handleWhisperSubmit(e)} className="mt-3 space-y-3">
              <div>
                <textarea
                  aria-label="Whisper instruction"
                  rows={3}
                  maxLength={1000}
                  value={whisperText}
                  onChange={(e) => setWhisperText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void submitWhisper();
                    }
                  }}
                  placeholder="Tell them the API deploy goes out at 4 PM IST and I'll share the link right after…"
                  className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                />
                <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[#666666]">
                  <span>⌘/Ctrl + Enter</span>
                  <span>{whisperText.length}/1000</span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-xs text-[#888888]" htmlFor="whisper-channel">
                  Channel
                </label>
                <select
                  id="whisper-channel"
                  value={whisperChannel}
                  onChange={(e) =>
                    setWhisperChannel(e.target.value === 'meet_chat' ? 'meet_chat' : 'voice')
                  }
                  className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-2.5 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                >
                  <option value="voice">Voice (Speak Aloud)</option>
                  <option value="meet_chat">Meet Chat</option>
                </select>
              </div>
              <button
                type="submit"
                disabled={sendingCommand || !whisperText.trim()}
                className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {pendingCommandType === 'whisper' ? 'Sending Whisper…' : 'Send Whisper'}
              </button>
            </form>
          </section>

          {/* 3. Brief & Grounding Context Panel */}
          {preCallBrief ? (
            <section className="rounded-[2px] border border-[#222222] bg-[#181818]">
              <button
                type="button"
                aria-expanded={!briefCollapsed}
                onClick={() => setBriefCollapsed((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-3 text-left"
              >
                <span className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-white">
                  <FileText className="h-3.5 w-3.5 text-[#888888]" aria-hidden="true" />
                  Pre-Call Brief &amp; Grounding
                </span>
                <span className="font-mono text-[10px] text-[#888888]">
                  {briefCollapsed ? 'SHOW' : 'HIDE'}
                </span>
              </button>
              {!briefCollapsed ? (
                <div className="space-y-3 border-t border-[#222222] p-4 text-xs">
                  <p className="leading-relaxed text-[#d4d4d4]">{preCallBrief.summary}</p>
                  {preCallBrief.keyFacts.length > 0 ? (
                    <div>
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
                        Key Facts
                      </div>
                      <ul className="list-disc space-y-1 pl-4 text-[#a8a8a8]">
                        {preCallBrief.keyFacts.map((fact, i) => (
                          <li key={i}>{fact}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {preCallBrief.citedChunkIds.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="font-mono text-[10px] text-[#666666]">CHUNKS:</span>
                      {preCallBrief.citedChunkIds.map((cid) => (
                        <code
                          key={cid}
                          className="rounded-[2px] border border-[#222222] bg-[#000000] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8]"
                        >
                          {cid.slice(0, 8)}
                        </code>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Standalone Agent Turns & Whispers */}
          {standaloneTurns.length > 0 ? (
            <section className="space-y-2.5 rounded-[2px] border border-[#222222] bg-[#181818] p-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
                Agent Turns &amp; Whispers ({standaloneTurns.length})
              </h3>
              <div className="space-y-2">
                {standaloneTurns.map((turn) => (
                  <AgentTurnCard key={turn.id} turn={turn} compact />
                ))}
              </div>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function AgentTurnCard({ turn, compact = false }: { turn: AgentTurn; compact?: boolean }) {
  const confidence = turn.clefDecisionJson?.confidence;
  return (
    <div
      className={`${
        compact ? '' : 'ml-4'
      } rounded-[2px] border border-[#222222] border-l-2 border-l-[#4d6bff] bg-[#181818] p-3`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-white">
            <Terminal className="h-3 w-3 text-[#4d6bff]" aria-hidden="true" />
            Pikapi Delegate
          </span>
          <TierBadge tier={turn.tier} />
          <span className="rounded-[2px] border border-[#2a2a2a] bg-[#222222] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8]">
            {turn.channel} · {turn.status}
          </span>
        </div>
        {confidence !== undefined ? (
          <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#a8a8a8]">
            <Volume2 className="h-3 w-3 text-[#888888]" aria-hidden="true" />
            cf/clef {(confidence * 100).toFixed(0)}%
          </span>
        ) : null}
      </div>

      {turn.spokenText ? (
        <p className="mt-2 break-words text-sm leading-relaxed text-white">{turn.spokenText}</p>
      ) : (
        <p className="mt-1.5 break-words font-mono text-xs text-[#888888]">
          {turn.clefDecisionJson?.reason ?? 'Evaluated without speaking'}
        </p>
      )}

      {turn.citedChunkIds.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[#888888]">
          <span>cited:</span>
          {turn.citedChunkIds.map((id) => (
            <code
              key={id}
              className="rounded-[2px] border border-[#222222] bg-[#000000] px-1.5 py-0.5 text-[#a8a8a8]"
            >
              {id.slice(0, 8)}
            </code>
          ))}
        </div>
      ) : null}
    </div>
  );
}
