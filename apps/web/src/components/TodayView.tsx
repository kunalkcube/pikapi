'use client';

import {
  ArrowRight,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  Radio,
  RefreshCw,
  RotateCcw,
  Terminal,
  Users,
  Video,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MeetingStateBadge } from '@/components/StatusBadges';
import { apiClient, ApiClientError } from '@/lib/api-client';
import {
  formatTimeRange,
  getMeetingAttendees,
  isActiveCallState,
  isDailyElevenAmMeeting,
  type ActiveBotStatus,
  type DelegateHealthResponse,
  type MeetingItem,
} from '@/lib/types';

function isCompletedMeeting(meeting: MeetingItem): boolean {
  return meeting.state === 'READY' || meeting.state === 'POST_PROCESSING';
}

function canManualJoin(meeting: MeetingItem): boolean {
  if (!meeting.meetUrl) return false;
  return (
    meeting.state === 'SCHEDULED' ||
    meeting.state === 'PREPARING' ||
    meeting.state === 'FAILED' ||
    meeting.state === 'NEEDS_AUTH'
  );
}

function canRetryMeeting(meeting: MeetingItem): boolean {
  return meeting.state === 'FAILED' || meeting.state === 'NEEDS_AUTH';
}

type ScheduleFilter = 'all' | 'upcoming' | 'recent';
type MeetingActionKind = 'settings' | 'join' | 'retry';

export function TodayView() {
  const router = useRouter();
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [activeBot, setActiveBot] = useState<ActiveBotStatus | null>(null);
  const [delegateHealth, setDelegateHealth] = useState<DelegateHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ScheduleFilter>('all');

  const [dailyNote, setDailyNote] = useState('');
  const [dailyNoteSaving, setDailyNoteSaving] = useState(false);
  const [dailyNoteFeedback, setDailyNoteFeedback] = useState<string | null>(null);
  const [dailyNoteError, setDailyNoteError] = useState<string | null>(null);

  const [syncingCalendar, setSyncingCalendar] = useState(false);
  const [syncBanner, setSyncBanner] = useState<string | null>(null);

  const [briefExpanded, setBriefExpanded] = useState(true);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  const [busyMeetings, setBusyMeetings] = useState<Record<string, MeetingActionKind>>({});
  const busyMeetingsRef = useRef<Set<string>>(new Set());

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meetingsRes, personaRes, healthRes] = await Promise.all([
        apiClient.listMeetings({ filter: 'all', limit: 50 }),
        apiClient.getPersona(),
        apiClient.getDelegateHealth().catch(() => null),
      ]);
      setMeetings(meetingsRes.meetings);
      setDailyNote(personaRes.persona.currentFocus ?? '');
      setActiveBot(healthRes?.activeBot ?? null);
      setDelegateHealth(healthRes);

      const drafts: Record<string, string> = {};
      for (const m of meetingsRes.meetings) {
        drafts[m.id] = m.morningNote ?? '';
      }
      setNoteDrafts(drafts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load schedule');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const activeCallMeeting = useMemo(() => {
    if (activeBot) {
      const found = meetings.find((m) => m.id === activeBot.meetingId);
      if (found) return found;
    }
    return meetings.find((m) => isActiveCallState(m.state)) ?? null;
  }, [activeBot, meetings]);

  const activeCallMeetingId = activeCallMeeting?.id ?? activeBot?.meetingId ?? null;

  const stats = useMemo(() => {
    const now = Date.now();
    const upcoming = meetings.filter(
      (m) =>
        !isCompletedMeeting(m) &&
        (isActiveCallState(m.state) ||
          m.state === 'SCHEDULED' ||
          m.state === 'PREPARING' ||
          new Date(m.scheduledEnd).getTime() >= now),
    );
    const armed = upcoming.filter((m) => m.autoJoin && !m.skipToday);
    const attended = meetings.filter((m) => m.state === 'READY');
    return {
      upcomingCount: upcoming.length,
      armedCount: armed.length,
      attendedCount: attended.length,
    };
  }, [meetings]);

  const featuredMeeting = useMemo(() => {
    const now = Date.now();
    const upcomingOrLive = meetings.filter(
      (m) =>
        !isCompletedMeeting(m) &&
        (isActiveCallState(m.state) ||
          m.state === 'SCHEDULED' ||
          m.state === 'PREPARING' ||
          new Date(m.scheduledEnd).getTime() >= now),
    );
    const pool = upcomingOrLive.length > 0 ? upcomingOrLive : meetings;
    return pool.find((m) => isDailyElevenAmMeeting(m)) ?? pool[0] ?? null;
  }, [meetings]);

  const filteredMeetings = useMemo(() => {
    const now = Date.now();
    if (filter === 'upcoming') {
      return meetings.filter(
        (m) =>
          !isCompletedMeeting(m) &&
          (isActiveCallState(m.state) ||
            m.state === 'SCHEDULED' ||
            m.state === 'PREPARING' ||
            new Date(m.scheduledEnd).getTime() >= now),
      );
    }
    if (filter === 'recent') {
      return meetings
        .filter((m) => isCompletedMeeting(m) || m.endedAt !== null)
        .sort(
          (a, b) =>
            new Date(b.scheduledStart).getTime() - new Date(a.scheduledStart).getTime(),
        );
    }
    return meetings;
  }, [filter, meetings]);

  const beginMeetingAction = (meetingId: string, kind: MeetingActionKind): boolean => {
    if (busyMeetingsRef.current.has(meetingId)) return false;
    busyMeetingsRef.current.add(meetingId);
    setBusyMeetings((prev) => ({ ...prev, [meetingId]: kind }));
    return true;
  };

  const endMeetingAction = (meetingId: string) => {
    busyMeetingsRef.current.delete(meetingId);
    setBusyMeetings((prev) => {
      const next = { ...prev };
      delete next[meetingId];
      return next;
    });
  };

  const handleSaveDailyNote = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = dailyNote.trim();
    if (!trimmed || dailyNoteSaving) return;
    if (trimmed.length > 2000) {
      setDailyNoteError('Daily focus note must be 2,000 characters or fewer.');
      return;
    }
    setDailyNoteSaving(true);
    setDailyNoteFeedback(null);
    setDailyNoteError(null);
    try {
      const res = await apiClient.updateDailyNote({ note: trimmed });
      setDailyNote(res.persona.currentFocus);
      setDailyNoteFeedback(
        `Saved to Context Vault (${res.chunksCount} chunk${res.chunksCount === 1 ? '' : 's'} indexed)`,
      );
    } catch (err) {
      setDailyNoteError(err instanceof Error ? err.message : 'Failed to save daily focus');
    } finally {
      setDailyNoteSaving(false);
    }
  };

  const handleSyncCalendar = async () => {
    if (syncingCalendar) return;
    setSyncingCalendar(true);
    setSyncBanner(null);
    setError(null);
    try {
      const res = await apiClient.syncCalendar();
      const warningSuffix =
        res.delegateInviteWarnings > 0
          ? ` · ${res.delegateInviteWarnings} delegate invite warning(s)`
          : '';
      setSyncBanner(
        `Synced ${res.syncedCount} event(s) · ${res.createdCount} new, ${res.updatedCount} updated${warningSuffix}`,
      );
      await loadData();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'NEEDS_AUTH') {
        setError('Google Workspace OAuth needs authentication before syncing Calendar.');
      } else {
        setError(err instanceof Error ? err.message : 'Calendar sync failed');
      }
    } finally {
      setSyncingCalendar(false);
    }
  };

  const handleToggleSetting = async (
    meeting: MeetingItem,
    patch: { autoJoin?: boolean; skipToday?: boolean; morningNote?: string | null },
  ) => {
    if (!beginMeetingAction(meeting.id, 'settings')) return;
    setError(null);
    try {
      const res = await apiClient.updateMeetingSettings(meeting.id, patch);
      setMeetings((prev) => prev.map((m) => (m.id === meeting.id ? res.meeting : m)));
      if (patch.morningNote !== undefined) {
        setNoteDrafts((prev) => ({ ...prev, [meeting.id]: res.meeting.morningNote ?? '' }));
        setEditingNoteId(null);
        setSyncBanner(
          patch.morningNote
            ? `Saved morning note for "${meeting.title}".`
            : `Cleared morning note for "${meeting.title}".`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update meeting settings');
    } finally {
      endMeetingAction(meeting.id);
    }
  };

  const handleJoinNow = async (meeting: MeetingItem) => {
    if (!beginMeetingAction(meeting.id, 'join')) return;
    setError(null);
    try {
      await apiClient.joinMeeting(meeting.id);
      router.push(`/live/${meeting.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enqueue live meeting join');
    } finally {
      endMeetingAction(meeting.id);
    }
  };

  const handleRetryMeeting = async (meeting: MeetingItem) => {
    if (!beginMeetingAction(meeting.id, 'retry')) return;
    setError(null);
    try {
      const res = await apiClient.retryMeeting(meeting.id);
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === meeting.id ? { ...m, state: res.status, lastError: null } : m,
        ),
      );
      setSyncBanner(
        `Meeting "${meeting.title}" reset to ${res.status}${res.briefCompiled ? ' and pre-call brief compiled' : ''}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retry meeting');
    } finally {
      endMeetingAction(meeting.id);
    }
  };

  const featuredAttendees = featuredMeeting ? getMeetingAttendees(featuredMeeting) : [];
  const featuredBrief = featuredMeeting?.compiledBriefJson ?? null;
  const featuredBusy = featuredMeeting ? busyMeetings[featuredMeeting.id] : undefined;
  const featuredCompleted = featuredMeeting ? isCompletedMeeting(featuredMeeting) : false;

  const todayFormatted = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date()),
    [],
  );

  const delegateStatusLabel =
    delegateHealth?.delegate.status === 'valid'
      ? 'VALID'
      : delegateHealth?.delegate.status === 'expired'
        ? 'EXPIRED'
        : 'STANDBY';

  return (
    <div className="space-y-6">
      {/* Page Header Row */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#222222] pb-5">
        <div>
          <div className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#737373]">
            {todayFormatted}
          </div>
          <h1 className="mt-1 text-[26px] font-medium leading-[1.15] tracking-[-0.02em] text-white">
            Today &amp; Schedule
          </h1>
        </div>

        <button
          type="button"
          onClick={() => void handleSyncCalendar()}
          disabled={syncingCalendar}
          className="inline-flex h-9 items-center gap-2 rounded-[2px] border border-[#333333] bg-[#202020] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a] disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-[#a8a8a8] ${syncingCalendar ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          {syncingCalendar ? 'Syncing…' : 'Sync Calendar'}
        </button>
      </div>

      {/* Inline Notifications */}
      {syncBanner ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-[2px] border border-[#333333] bg-[#181818] px-4 py-2.5 text-xs text-white"
        >
          <span className="font-mono text-[#a8a8a8]">{syncBanner}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setSyncBanner(null)}
            className="rounded-[2px] p-1 text-[#737373] hover:bg-[#222222] hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-4 py-3 text-xs text-[#e5484d]"
        >
          <span>{error}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
            className="rounded-[2px] p-1 text-[#e5484d] hover:bg-[#222222]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* Active Call Banner */}
      {activeCallMeetingId ? (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-[2px] border border-[#4d6bff]/45 bg-[#161616] p-4">
          <div className="flex items-center gap-3.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[2px] border border-[#4d6bff]/35 bg-[#0f0f0f] text-[#4d6bff]">
              <Radio className="h-4 w-4 animate-pulse" aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.08em] text-[#4d6bff]">
                  <span
                    className="h-1.5 w-1.5 animate-pulse rounded-[1px] bg-[#4d6bff]"
                    aria-hidden="true"
                  />
                  Live Call
                </span>
                {activeCallMeeting ? <MeetingStateBadge state={activeCallMeeting.state} /> : null}
              </div>
              <div className="mt-0.5 text-sm font-medium text-white">
                {activeCallMeeting?.title ?? activeBot?.title ?? 'Active Google Meet'}
              </div>
            </div>
          </div>
          <Link
            href={`/live/${activeCallMeetingId}`}
            className="inline-flex h-9 items-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3]"
          >
            Open Live Cockpit
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      ) : null}

      {/* 4-Cell Hairline Telemetry Strip (Strict Monochrome) */}
      <div className="grid grid-cols-2 divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#161616] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <div className="px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]">
            Upcoming
          </div>
          <div className="mt-1 font-mono text-xl font-medium text-white">
            {loading ? '--' : stats.upcomingCount}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]">
            Auto-Join Armed
          </div>
          <div className="mt-1 font-mono text-xl font-medium text-white">
            {loading ? '--' : stats.armedCount}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]">
            Attended
          </div>
          <div className="mt-1 font-mono text-xl font-medium text-white">
            {loading ? '--' : stats.attendedCount}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]">
            Delegate Session
          </div>
          <div
            className={`mt-1.5 flex items-center gap-2 font-mono text-sm font-medium ${
              delegateStatusLabel === 'EXPIRED'
                ? 'text-[#e5484d]'
                : delegateStatusLabel === 'VALID'
                  ? 'text-white'
                  : 'text-[#737373]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-[1px] ${
                delegateStatusLabel === 'EXPIRED'
                  ? 'bg-[#e5484d]'
                  : delegateStatusLabel === 'VALID'
                    ? 'bg-[#4d6bff]'
                    : 'bg-[#525252]'
              }`}
              aria-hidden="true"
            />
            {delegateStatusLabel}
          </div>
        </div>
      </div>

      {/* Daily Focus Context Bar */}
      <section className="rounded-[2px] border border-[#222222] bg-[#161616] p-4">
        <form onSubmit={(e) => void handleSaveDailyNote(e)} className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="daily-focus-input"
              className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]"
            >
              <Terminal className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
              What I’m working on today
            </label>
            {dailyNoteFeedback ? (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 font-mono text-[11px] text-white"
              >
                <Check className="h-3 w-3 text-[#4d6bff]" aria-hidden="true" />
                {dailyNoteFeedback}
              </span>
            ) : (
              <span className="font-mono text-[11px] text-[#525252]">
                Indexed to Vault · Tier-1 context
              </span>
            )}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="daily-focus-input"
              type="text"
              maxLength={2000}
              value={dailyNote}
              onChange={(e) => {
                setDailyNote(e.target.value);
                if (dailyNoteFeedback) setDailyNoteFeedback(null);
                if (dailyNoteError) setDailyNoteError(null);
              }}
              placeholder="e.g., Finished OAuth migration; running integration tests today, no blockers"
              className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-sm text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
            />
            <button
              type="submit"
              disabled={dailyNoteSaving || !dailyNote.trim()}
              className="h-9 shrink-0 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
            >
              {dailyNoteSaving ? 'Saving…' : 'Save Daily Status'}
            </button>
          </div>
          {dailyNoteError ? (
            <div
              role="alert"
              className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
            >
              {dailyNoteError}
            </div>
          ) : null}
        </form>
      </section>

      {/* Featured Meeting Card */}
      {featuredMeeting ? (
        <section
          aria-label="Featured Meeting"
          className={`rounded-[2px] border border-[#2a2a2a] bg-[#161616] p-5 ${
            featuredCompleted ? '' : 'border-t-2 border-t-[#0007cd]'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-[2px] border border-[#2a2a2a] bg-[#202020] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-[#a8a8a8]">
                  {featuredCompleted
                    ? 'Latest Attended'
                    : isDailyElevenAmMeeting(featuredMeeting)
                      ? 'Daily 11:00 AM'
                      : 'Next Call'}
                </span>
                <MeetingStateBadge state={featuredMeeting.state} />
                {!featuredCompleted && featuredMeeting.skipToday ? (
                  <span className="rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 text-[11px] font-medium text-[#c99738]">
                    Skipped Today
                  </span>
                ) : null}
              </div>

              <h2 className="break-words text-lg font-medium tracking-[-0.01em] text-white">
                {featuredMeeting.title}
              </h2>

              <div className="flex flex-wrap items-center gap-4 text-xs text-[#737373]">
                <span className="inline-flex items-center gap-1.5 font-mono text-[12px] text-[#a8a8a8]">
                  <Clock className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                  {formatTimeRange(featuredMeeting.scheduledStart, featuredMeeting.scheduledEnd)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                  {featuredAttendees.length} attendee{featuredAttendees.length === 1 ? '' : 's'}
                </span>
              </div>
            </div>

            {/* Featured Controls: Completed vs Upcoming */}
            {featuredCompleted ? (
              <div className="flex items-center gap-2">
                <Link
                  href={`/meetings/${featuredMeeting.id}`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                >
                  View Recap
                  <ArrowRight className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                </Link>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  role="switch"
                  aria-checked={featuredMeeting.autoJoin}
                  disabled={Boolean(featuredBusy)}
                  onClick={() =>
                    void handleToggleSetting(featuredMeeting, {
                      autoJoin: !featuredMeeting.autoJoin,
                    })
                  }
                  className={`inline-flex h-8 items-center gap-1.5 rounded-[2px] border px-2.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                    featuredMeeting.autoJoin
                      ? 'border-[#333333] bg-[#222222] text-white'
                      : 'border-[#222222] bg-[#0f0f0f] text-[#737373] hover:text-white'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-[1px] ${
                      featuredMeeting.autoJoin ? 'bg-[#4d6bff]' : 'bg-[#525252]'
                    }`}
                    aria-hidden="true"
                  />
                  Auto-Join: {featuredMeeting.autoJoin ? 'On' : 'Off'}
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={featuredMeeting.skipToday}
                  disabled={Boolean(featuredBusy)}
                  onClick={() =>
                    void handleToggleSetting(featuredMeeting, {
                      skipToday: !featuredMeeting.skipToday,
                    })
                  }
                  className={`h-8 rounded-[2px] border px-2.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                    featuredMeeting.skipToday
                      ? 'border-[#c99738]/35 bg-[#181818] text-[#c99738]'
                      : 'border-[#222222] bg-transparent text-[#737373] hover:border-[#333333] hover:text-white'
                  }`}
                >
                  {featuredMeeting.skipToday ? 'Skipping Today' : 'Skip Today'}
                </button>

                {canRetryMeeting(featuredMeeting) ? (
                  <button
                    type="button"
                    disabled={Boolean(featuredBusy)}
                    onClick={() => void handleRetryMeeting(featuredMeeting)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-3 text-xs font-medium text-[#c99738] hover:bg-[#222222] disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    {featuredBusy === 'retry' ? 'Retrying…' : 'Retry'}
                  </button>
                ) : null}

                {canManualJoin(featuredMeeting) ? (
                  <button
                    type="button"
                    disabled={Boolean(featuredBusy)}
                    onClick={() => void handleJoinNow(featuredMeeting)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                  >
                    <Video className="h-3.5 w-3.5" aria-hidden="true" />
                    {featuredBusy === 'join' ? 'Joining…' : 'Join Now'}
                  </button>
                ) : (
                  <Link
                    href={`/live/${featuredMeeting.id}`}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
                  >
                    <Radio className="h-3.5 w-3.5 text-[#4d6bff]" aria-hidden="true" />
                    Live Cockpit
                  </Link>
                )}

                <Link
                  href={`/meetings/${featuredMeeting.id}`}
                  className="inline-flex h-8 items-center rounded-[2px] px-2.5 text-xs font-medium text-[#737373] transition-colors hover:text-white"
                >
                  Details
                </Link>
              </div>
            )}
          </div>

          {/* Pre-Call Compiled Brief Preview */}
          <div className="mt-4 border-t border-[#222222] pt-3">
            <button
              type="button"
              aria-expanded={briefExpanded}
              onClick={() => setBriefExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between py-1 text-left text-xs font-medium text-[#a8a8a8] hover:text-white"
            >
              <span className="flex items-center gap-2">
                <FileText className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                <span>Pre-Call Brief</span>
                <span className="rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-1.5 py-0.5 font-mono text-[10px] text-[#737373]">
                  {featuredBrief ? 'COMPILED' : 'T-15M'}
                </span>
              </span>
              {briefExpanded ? (
                <ChevronUp className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
              )}
            </button>

            {briefExpanded ? (
              <div className="mt-3 space-y-3 text-xs text-[#a8a8a8]">
                {featuredBrief ? (
                  <>
                    <p className="leading-relaxed text-white">{featuredBrief.summary}</p>
                    <div className="grid gap-px overflow-hidden rounded-[2px] border border-[#222222] bg-[#222222] md:grid-cols-3">
                      <div className="bg-[#0f0f0f] p-3">
                        <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                          Recent Decisions
                        </div>
                        {featuredBrief.recentDecisions.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4 text-[#a8a8a8]">
                            {featuredBrief.recentDecisions.map((d, idx) => (
                              <li key={idx}>{d}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-[#525252]">None recorded</p>
                        )}
                      </div>
                      <div className="bg-[#0f0f0f] p-3">
                        <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                          Open Action Items
                        </div>
                        {featuredBrief.openActionItems.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4 text-[#a8a8a8]">
                            {featuredBrief.openActionItems.map((item, idx) => (
                              <li key={idx}>{item}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-[#525252]">None open</p>
                        )}
                      </div>
                      <div className="bg-[#0f0f0f] p-3">
                        <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                          Key Facts
                        </div>
                        {featuredBrief.keyFacts.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4 text-[#a8a8a8]">
                            {featuredBrief.keyFacts.map((fact, idx) => (
                              <li key={idx}>{fact}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-[#525252]">None indexed</p>
                        )}
                      </div>
                    </div>
                  </>
                ) : featuredMeeting.briefPreview ? (
                  <p className="text-[#a8a8a8]">{featuredMeeting.briefPreview.summary}</p>
                ) : (
                  <p className="text-[#737373]">
                    Compiles automatically 15 minutes before the call from your daily focus and
                    Context Vault.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Full Schedule Directory */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
            <Calendar className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
            Schedule ({filteredMeetings.length})
          </h2>
          <div
            role="tablist"
            aria-label="Filter schedule"
            className="inline-flex rounded-[2px] border border-[#222222] bg-[#161616] p-0.5 text-xs"
          >
            {(['all', 'upcoming', 'recent'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={filter === tab}
                onClick={() => setFilter(tab)}
                className={`rounded-[2px] px-3 py-1 font-medium capitalize transition-colors ${
                  filter === tab
                    ? 'bg-[#222222] text-white'
                    : 'text-[#737373] hover:text-white'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center font-mono text-xs text-[#737373]">
            Loading schedule…
          </div>
        ) : filteredMeetings.length === 0 ? (
          <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center">
            <p className="text-sm text-[#737373]">No meetings found for this filter.</p>
            <button
              type="button"
              onClick={() => void handleSyncCalendar()}
              disabled={syncingCalendar}
              className="mt-4 inline-flex h-9 items-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncingCalendar ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {syncingCalendar ? 'Syncing…' : 'Sync Calendar'}
            </button>
          </div>
        ) : (
          <div className="divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#161616]">
            {filteredMeetings.map((meeting) => {
              const attendees = getMeetingAttendees(meeting);
              const isCompleted = isCompletedMeeting(meeting);
              const isEditingNote = !isCompleted && editingNoteId === meeting.id;
              const busyKind = busyMeetings[meeting.id];
              const isBusy = Boolean(busyKind);

              return (
                <div
                  key={meeting.id}
                  className="px-4 py-3.5 transition-colors hover:bg-[#1a1a1a]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/meetings/${meeting.id}`}
                          className="truncate text-sm font-medium text-white hover:underline hover:underline-offset-4"
                        >
                          {meeting.title}
                        </Link>
                        <MeetingStateBadge state={meeting.state} />
                        {!isCompleted && meeting.skipToday ? (
                          <span className="rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-1.5 py-0.5 text-[10px] font-medium text-[#c99738]">
                            Skipped
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-3 text-xs text-[#737373]">
                        <span className="font-mono text-[11px] text-[#a8a8a8]">
                          {formatTimeRange(meeting.scheduledStart, meeting.scheduledEnd)}
                        </span>
                        <span>
                          {attendees.length} attendee{attendees.length === 1 ? '' : 's'}
                        </span>
                        {meeting.morningNote ? (
                          <span className="truncate text-[#737373]">
                            Note: <span className="text-[#a8a8a8]">{meeting.morningNote}</span>
                          </span>
                        ) : null}
                        {meeting.lastError ? (
                          <span className="truncate text-[#e5484d]" title={meeting.lastError}>
                            Error: {meeting.lastError}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Completed rows show ONLY View Recap; upcoming/active rows stay compact */}
                    {isCompleted ? (
                      <div className="flex shrink-0 items-center">
                        <Link
                          href={`/meetings/${meeting.id}`}
                          className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                        >
                          View Recap
                          <ArrowRight className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                        </Link>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={meeting.autoJoin}
                          disabled={isBusy}
                          onClick={() =>
                            void handleToggleSetting(meeting, { autoJoin: !meeting.autoJoin })
                          }
                          className={`inline-flex h-7 items-center gap-1.5 rounded-[2px] border px-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                            meeting.autoJoin
                              ? 'border-[#333333] bg-[#222222] text-white'
                              : 'border-[#222222] bg-transparent text-[#737373] hover:text-white'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-[1px] ${
                              meeting.autoJoin ? 'bg-[#4d6bff]' : 'bg-[#525252]'
                            }`}
                            aria-hidden="true"
                          />
                          Auto-Join
                        </button>

                        <button
                          type="button"
                          role="switch"
                          aria-label={meeting.skipToday ? 'Skipping Today' : 'Skip Today'}
                          aria-checked={meeting.skipToday}
                          disabled={isBusy}
                          onClick={() =>
                            void handleToggleSetting(meeting, { skipToday: !meeting.skipToday })
                          }
                          className={`h-7 rounded-[2px] px-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                            meeting.skipToday
                              ? 'border border-[#c99738]/35 bg-[#181818] text-[#c99738]'
                              : 'text-[#737373] hover:bg-[#222222] hover:text-white'
                          }`}
                        >
                          {meeting.skipToday ? 'Skipped' : 'Skip'}
                        </button>

                        <button
                          type="button"
                          aria-label={isEditingNote ? 'Close Morning Note' : 'Morning Note'}
                          aria-expanded={isEditingNote}
                          onClick={() => setEditingNoteId(isEditingNote ? null : meeting.id)}
                          className={`h-7 rounded-[2px] px-2 text-[11px] font-medium transition-colors ${
                            isEditingNote
                              ? 'bg-[#222222] text-white'
                              : 'text-[#737373] hover:bg-[#222222] hover:text-white'
                          }`}
                        >
                          {isEditingNote ? 'Close' : 'Note'}
                        </button>

                        {canRetryMeeting(meeting) ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRetryMeeting(meeting)}
                            className="inline-flex h-7 items-center gap-1 rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2.5 text-[11px] font-medium text-[#c99738] hover:bg-[#222222] disabled:opacity-50"
                          >
                            <RotateCcw className="h-3 w-3" aria-hidden="true" />
                            {busyKind === 'retry' ? 'Retrying…' : 'Retry'}
                          </button>
                        ) : null}

                        {canManualJoin(meeting) ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleJoinNow(meeting)}
                            className="inline-flex h-7 items-center gap-1 rounded-[2px] bg-[#0007cd] px-2.5 text-[11px] font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                          >
                            <Video className="h-3 w-3" aria-hidden="true" />
                            {busyKind === 'join' ? 'Joining…' : 'Join Now'}
                          </button>
                        ) : isActiveCallState(meeting.state) ? (
                          <Link
                            href={`/live/${meeting.id}`}
                            className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-[#4d6bff]/45 bg-[#202020] px-2.5 text-[11px] font-medium text-white hover:bg-[#2a2a2a]"
                          >
                            <span
                              className="h-1.5 w-1.5 animate-pulse rounded-[1px] bg-[#4d6bff]"
                              aria-hidden="true"
                            />
                            Live
                          </Link>
                        ) : (
                          <Link
                            href={`/meetings/${meeting.id}`}
                            className="inline-flex h-7 items-center rounded-[2px] border border-[#2a2a2a] bg-[#202020] px-2.5 text-[11px] font-medium text-[#a8a8a8] hover:text-white"
                          >
                            Details
                          </Link>
                        )}
                      </div>
                    )}
                  </div>

                  {isEditingNote ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleToggleSetting(meeting, {
                          morningNote: (noteDrafts[meeting.id] ?? '').trim() || null,
                        });
                      }}
                      className="mt-3 flex flex-col gap-2 border-t border-[#222222] pt-3 sm:flex-row"
                    >
                      <input
                        type="text"
                        aria-label={`Morning note for ${meeting.title}`}
                        maxLength={4000}
                        value={noteDrafts[meeting.id] ?? ''}
                        onChange={(e) =>
                          setNoteDrafts((prev) => ({
                            ...prev,
                            [meeting.id]: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditingNoteId(null);
                          }
                        }}
                        placeholder="Add meeting-specific talking points or instructions for Pikapi…"
                        className="h-9 flex-1 rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={isBusy}
                        className="h-9 rounded-[2px] bg-[#0007cd] px-3.5 text-xs font-medium text-white hover:bg-[#0c14e6] disabled:opacity-50"
                      >
                        {busyKind === 'settings' ? 'Saving…' : 'Save Note'}
                      </button>
                    </form>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
