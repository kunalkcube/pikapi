'use client';

import {
  ArrowRight,
  Calendar,
  MessageSquareText,
  Quote,
  RefreshCw,
  Search,
  Send,
  Terminal,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MeetingStateBadge } from '@/components/StatusBadges';
import { apiClient } from '@/lib/api-client';
import {
  formatOffsetMs,
  formatTimeRange,
  getMeetingAttendees,
  isActiveCallState,
  type MeetingItem,
  type MeetingQAResponse,
} from '@/lib/types';

interface QaMessage {
  id: string;
  question: string;
  response: MeetingQAResponse;
}

export function MeetingsHubView() {
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<string>('ALL');

  const [qaQuestion, setQaQuestion] = useState('');
  const [qaLoading, setQaLoading] = useState(false);
  const [qaError, setQaError] = useState<string | null>(null);
  const [qaHistory, setQaHistory] = useState<QaMessage[]>([]);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await apiClient.listMeetings({ filter: 'all', limit: 100 });
        if (!active) return;
        const sorted = [...res.meetings].sort(
          (a, b) =>
            new Date(b.scheduledStart).getTime() - new Date(a.scheduledStart).getTime(),
        );
        setMeetings(sorted);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Failed to load meetings');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [reloadNonce]);

  const filteredMeetings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return meetings.filter((m) => {
      if (stateFilter === 'LIVE') {
        if (!isActiveCallState(m.state)) return false;
      } else if (stateFilter !== 'ALL' && m.state !== stateFilter) {
        return false;
      }
      if (!q) return true;
      const inTitle = m.title.toLowerCase().includes(q);
      const inSummary =
        (m.compiledBriefJson?.summary?.toLowerCase().includes(q) ?? false) ||
        (m.briefPreview?.summary?.toLowerCase().includes(q) ?? false);
      const inAttendees = getMeetingAttendees(m).some(
        (a) =>
          a.email.toLowerCase().includes(q) ||
          (a.name?.toLowerCase().includes(q) ?? false),
      );
      return inTitle || inSummary || inAttendees;
    });
  }, [meetings, searchQuery, stateFilter]);

  const submitAsk = async () => {
    const q = qaQuestion.trim();
    if (!q || qaLoading) return;
    setQaLoading(true);
    setQaError(null);
    try {
      const response = await apiClient.askAcrossMeetings({ question: q });
      setQaHistory((prev) => [
        {
          id: `${Date.now()}-${prev.length}`,
          question: q,
          response,
        },
        ...prev,
      ]);
      setQaQuestion('');
    } catch (err) {
      setQaError(err instanceof Error ? err.message : 'Cross-meeting Q&A failed');
    } finally {
      setQaLoading(false);
    }
  };

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitAsk();
  };

  const hasActiveFilter = searchQuery.trim().length > 0 || stateFilter !== 'ALL';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#222222] pb-5">
        <div>
          <h1 className="text-[26px] font-medium leading-[1.15] tracking-[-0.02em] text-white">
            Meetings
          </h1>
          <p className="mt-1 text-sm text-[#737373]">
            Browse attended recaps or query transcripts across calls.
          </p>
        </div>
        <div className="font-mono text-xs text-[#737373]">
          {loading ? '--' : `${filteredMeetings.length} / ${meetings.length}`}
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-4 py-3 text-xs text-[#e5484d]"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={reload}
            className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: Meetings Directory (7 cols) */}
        <section className="space-y-4 lg:col-span-7">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#525252]"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search meetings"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search title, attendee, or brief…"
                className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#161616] pl-9 pr-3 text-sm text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <select
              aria-label="Filter by meeting state"
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value)}
              className="h-9 rounded-[2px] border border-[#333333] bg-[#161616] px-3 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
            >
              <option value="ALL">All States</option>
              <option value="READY">Attended</option>
              <option value="SCHEDULED">Scheduled</option>
              <option value="PREPARING">Preparing</option>
              <option value="LIVE">Live</option>
              <option value="POST_PROCESSING">Processing</option>
              <option value="NEEDS_AUTH">Needs Auth</option>
              <option value="FAILED">Failed</option>
            </select>

            {hasActiveFilter ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStateFilter('ALL');
                }}
                className="inline-flex h-9 items-center gap-1 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs text-[#a8a8a8] hover:bg-[#2a2a2a] hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                Reset
              </button>
            ) : null}
          </div>

          {loading ? (
            <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center font-mono text-xs text-[#737373]">
              Loading meetings…
            </div>
          ) : filteredMeetings.length === 0 ? (
            <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center text-sm text-[#737373]">
              No meetings match your filter.
            </div>
          ) : (
            <div className="overflow-hidden rounded-[2px] border border-[#222222] bg-[#161616]">
              <div className="hidden grid-cols-12 border-b border-[#222222] bg-[#141414] px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#737373] sm:grid">
                <span className="col-span-6">Meeting</span>
                <span className="col-span-4">Schedule</span>
                <span className="col-span-2 text-right">Status</span>
              </div>
              <div className="divide-y divide-[#222222]">
                {filteredMeetings.map((meeting) => {
                  const attendees = getMeetingAttendees(meeting);
                  const decisionsCount =
                    meeting.briefPreview?.recentDecisionsCount ??
                    meeting.compiledBriefJson?.recentDecisions.length;
                  const actionsCount =
                    meeting.briefPreview?.openActionItemsCount ??
                    meeting.compiledBriefJson?.openActionItems.length;
                  return (
                    <Link
                      key={meeting.id}
                      href={`/meetings/${meeting.id}`}
                      className="group block px-4 py-3.5 transition-colors hover:bg-[#1a1a1a]"
                    >
                      <div className="grid items-start gap-2 sm:grid-cols-12 sm:items-center">
                        <div className="min-w-0 sm:col-span-6">
                          <h2 className="truncate text-sm font-medium text-white group-hover:underline group-hover:underline-offset-4">
                            {meeting.title}
                          </h2>
                          {meeting.briefPreview?.summary ? (
                            <p className="mt-1 line-clamp-1 text-xs text-[#737373]">
                              {meeting.briefPreview.summary}
                            </p>
                          ) : null}
                          <div className="mt-1 flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-[#525252]">
                            <span>
                              {attendees.length} attendee{attendees.length === 1 ? '' : 's'}
                            </span>
                            {decisionsCount !== undefined ? (
                              <span>{decisionsCount} decisions</span>
                            ) : null}
                            {actionsCount !== undefined ? (
                              <span>{actionsCount} actions</span>
                            ) : null}
                          </div>
                        </div>

                        <div className="sm:col-span-4">
                          <div className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#a8a8a8]">
                            <Calendar
                              className="h-3 w-3 shrink-0 text-[#525252]"
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {formatTimeRange(meeting.scheduledStart, meeting.scheduledEnd)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 sm:col-span-2 sm:justify-end">
                          <MeetingStateBadge state={meeting.state} />
                          <ArrowRight
                            className="h-3.5 w-3.5 shrink-0 text-[#525252] transition-transform group-hover:translate-x-0.5 group-hover:text-white"
                            aria-hidden="true"
                          />
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Right: Cross-Meeting Q&A Console (5 cols) */}
        <section className="flex flex-col rounded-[2px] border border-[#222222] bg-[#161616] p-5 lg:col-span-5">
          <div className="flex items-center justify-between border-b border-[#222222] pb-3">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-[#4d6bff]" aria-hidden="true" />
              <h2 className="text-sm font-medium text-white">Ask About My Meetings</h2>
            </div>
            <span className="font-mono text-[10px] text-[#737373]">GROUNDED Q&amp;A</span>
          </div>

          <form onSubmit={(e) => void handleAsk(e)} className="mt-4 space-y-2.5">
            <div>
              <textarea
                aria-label="Ask a question across your meetings"
                rows={3}
                maxLength={2000}
                value={qaQuestion}
                onChange={(e) => setQaQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void submitAsk();
                  }
                }}
                placeholder="e.g., What did the team decide about deployment this week?"
                className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
              />
              <div className="mt-1 font-mono text-[10px] text-[#525252]">
                ⌘/Ctrl + Enter to submit
              </div>
            </div>
            <button
              type="submit"
              disabled={qaLoading || !qaQuestion.trim()}
              className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {qaLoading ? 'Searching transcripts…' : 'Ask Meetings'}
            </button>
          </form>

          {qaError ? (
            <div
              role="alert"
              className="mt-3 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] p-2.5 text-xs text-[#e5484d]"
            >
              {qaError}
            </div>
          ) : null}

          <div className="mt-4 flex-1 space-y-3 overflow-y-auto">
            {qaHistory.length === 0 ? (
              <div className="rounded-[2px] border border-[#222222] bg-[#000000] p-6 text-center text-xs text-[#525252]">
                <MessageSquareText
                  className="mx-auto mb-2 h-5 w-5 text-[#525252]"
                  aria-hidden="true"
                />
                Query decisions, blockers, and quotes across meetings.
              </div>
            ) : (
              qaHistory.map((item) => (
                <div
                  key={item.id}
                  className="space-y-3 rounded-[2px] border border-[#222222] bg-[#000000] p-3.5"
                >
                  <div className="break-words border-b border-[#1f1f1f] pb-2 font-mono text-xs text-white">
                    <span className="mr-1.5 text-[#4d6bff]">&gt;</span>
                    {item.question}
                  </div>
                  <p className="whitespace-pre-line break-words text-xs leading-relaxed text-[#d4d4d4]">
                    {item.response.answer}
                  </p>
                  {item.response.citations.length > 0 ? (
                    <div className="space-y-1.5 border-t border-[#1f1f1f] pt-2.5">
                      <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                        Citations ({item.response.citations.length})
                      </div>
                      {item.response.citations.map((cit, idx) => {
                        const href =
                          cit.timestampMs !== undefined
                            ? `/meetings/${cit.meetingId}?t=${cit.timestampMs}`
                            : `/meetings/${cit.meetingId}`;
                        return (
                          <Link
                            key={idx}
                            href={href}
                            className="block rounded-[2px] border border-[#222222] bg-[#161616] p-2.5 text-xs transition-colors hover:border-[#333333] hover:bg-[#1b1b1b]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-white">
                              <span className="font-medium">
                                {cit.meetingTitle ?? cit.meetingId.slice(0, 8)}
                                {cit.speakerName ? ` · ${cit.speakerName}` : ''}
                              </span>
                              {cit.timestampMs !== undefined ? (
                                <span className="rounded-[2px] border border-[#333333] bg-[#000000] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8]">
                                  @{formatOffsetMs(cit.timestampMs)}
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-1.5 flex items-start gap-1.5 break-words text-[#737373]">
                              <Quote
                                className="mt-0.5 h-3 w-3 shrink-0 text-[#525252]"
                                aria-hidden="true"
                              />
                              <span>{cit.quote}</span>
                            </div>
                          </Link>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
