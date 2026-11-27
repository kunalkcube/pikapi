'use client';

import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  HelpCircle,
  ListChecks,
  Pencil,
  Quote,
  Radio,
  RefreshCw,
  Search,
  Send,
  Terminal,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { MeetingStateBadge, TierBadge } from '@/components/StatusBadges';
import { apiClient } from '@/lib/api-client';
import {
  formatOffsetMs,
  formatTimeRange,
  getMeetingAttendees,
  type ActionItemStatus,
  type AgentTurn,
  type MeetingDetailsResponse,
  type MeetingQAResponse,
} from '@/lib/types';
import { formatSafeDateTime } from '@/lib/validation';

interface MeetingDetailViewProps {
  meetingId: string;
}

function parseTimestampParam(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function MeetingDetailView({ meetingId }: MeetingDetailViewProps) {
  const searchParams = useSearchParams();
  const initialTimestampParam = searchParams.get('t');

  const [details, setDetails] = useState<MeetingDetailsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [synthesizing, setSynthesizing] = useState(false);
  const [synthFeedback, setSynthFeedback] = useState<string | null>(null);

  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [highlightedTimestampMs, setHighlightedTimestampMs] = useState<number | null>(() =>
    parseTimestampParam(initialTimestampParam),
  );

  // Action item mutation tracking
  const [updatingActionId, setUpdatingActionId] = useState<string | null>(null);

  // Turn correction inline form state
  const [correctingTurnId, setCorrectingTurnId] = useState<string | null>(null);
  const [correctionDraft, setCorrectionDraft] = useState('');
  const [correctionSaving, setCorrectionSaving] = useState(false);
  const [correctionErrorByTurn, setCorrectionErrorByTurn] = useState<Record<string, string>>({});
  const [correctionSuccessByTurn, setCorrectionSuccessByTurn] = useState<Record<string, string>>(
    {},
  );

  // Single-meeting Q&A
  const [qaQuestion, setQaQuestion] = useState('');
  const [qaLoading, setQaLoading] = useState(false);
  const [qaResult, setQaResult] = useState<MeetingQAResponse | null>(null);
  const [qaError, setQaError] = useState<string | null>(null);

  useEffect(() => {
    setHighlightedTimestampMs(parseTimestampParam(initialTimestampParam));
  }, [initialTimestampParam]);

  const loadDetails = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.getMeetingDetails(meetingId);
      setDetails(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load meeting details');
    } finally {
      setLoading(false);
    }
  }, [meetingId]);

  useEffect(() => {
    void loadDetails();
  }, [loadDetails]);

  useEffect(() => {
    if (highlightedTimestampMs === null || !details) return;
    const matching = details.transcriptSegments.find(
      (s) => Math.abs(s.startedAtMs - highlightedTimestampMs) <= 10_000,
    );
    if (!matching) return;
    const el = document.getElementById(`segment-${matching.id}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [details, highlightedTimestampMs]);

  const handleResynthesize = async () => {
    if (synthesizing) return;
    setSynthesizing(true);
    setSynthFeedback(null);
    setError(null);
    try {
      const res = await apiClient.synthesizeMeeting(meetingId, { force: true });
      setSynthFeedback(
        `Re-synthesized summary & indexed ${res.indexedChunksCount} chunk(s).${
          res.emailed ? ' Recap email sent.' : ''
        }`,
      );
      await loadDetails();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to re-synthesize meeting');
    } finally {
      setSynthesizing(false);
    }
  };

  const handleActionStatusChange = async (actionId: string, status: ActionItemStatus) => {
    if (updatingActionId === actionId) return;
    setUpdatingActionId(actionId);
    setError(null);
    try {
      const res = await apiClient.updateActionItemStatus(actionId, status);
      setDetails((prev) => {
        if (!prev) return prev;
        const replace = (items: typeof prev.actionItems.all) =>
          items.map((item) => (item.id === actionId ? res.actionItem : item));
        return {
          ...prev,
          actionItems: {
            kunal: replace(prev.actionItems.kunal),
            team: replace(prev.actionItems.team),
            all: replace(prev.actionItems.all),
          },
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update action item');
    } finally {
      setUpdatingActionId(null);
    }
  };

  const handleSaveCorrection = async (turn: AgentTurn) => {
    const text = correctionDraft.trim();
    if (!text || correctionSaving) return;
    setCorrectionSaving(true);
    setCorrectionErrorByTurn((prev) => {
      const next = { ...prev };
      delete next[turn.id];
      return next;
    });
    try {
      const res = await apiClient.correctAgentTurn(turn.id, text);
      setDetails((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          agentTurns: prev.agentTurns.map((t) => (t.id === turn.id ? res.turn : t)),
        };
      });
      setCorrectionSuccessByTurn((prev) => ({
        ...prev,
        [turn.id]: `Correction saved & written back to Context Vault (${res.chunksCount} chunk${res.chunksCount === 1 ? '' : 's'} indexed)`,
      }));
      setCorrectingTurnId(null);
      setCorrectionDraft('');
    } catch (err) {
      setCorrectionErrorByTurn((prev) => ({
        ...prev,
        [turn.id]: err instanceof Error ? err.message : 'Failed to save turn correction',
      }));
    } finally {
      setCorrectionSaving(false);
    }
  };

  const submitAskMeeting = async () => {
    const q = qaQuestion.trim();
    if (!q || qaLoading) return;
    setQaLoading(true);
    setQaError(null);
    try {
      const res = await apiClient.askAboutMeeting(meetingId, { question: q });
      setQaResult(res);
    } catch (err) {
      setQaError(err instanceof Error ? err.message : 'Meeting Q&A failed');
    } finally {
      setQaLoading(false);
    }
  };

  const handleAskMeeting = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitAskMeeting();
  };

  const filteredSegments = useMemo(() => {
    if (!details) return [];
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return details.transcriptSegments;
    return details.transcriptSegments.filter(
      (s) => s.speakerName.toLowerCase().includes(q) || s.text.toLowerCase().includes(q),
    );
  }, [details, transcriptQuery]);

  if (loading) {
    return (
      <div className="rounded-[2px] border border-[#222222] bg-[#181818] p-8 text-center font-mono text-xs text-[#888888]">
        Loading meeting details…
      </div>
    );
  }

  if (!details) {
    return (
      <div className="space-y-4">
        <Link
          href="/meetings"
          className="inline-flex items-center gap-1.5 text-xs text-[#888888] hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to Meetings
        </Link>
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[2px] border border-[#e5484d]/40 bg-[#181818] p-5 text-sm text-[#e5484d]"
        >
          <span>{error ?? 'Meeting not found'}</span>
          <button
            type="button"
            onClick={() => void loadDetails()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  const { meeting, summary, actionItems, agentTurns, deferredQuestions } = details;
  const attendees = getMeetingAttendees(meeting);
  const formattedEmailedAt = formatSafeDateTime(summary?.emailedAt);

  return (
    <div className="space-y-6">
      {/* Breadcrumb + Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#222222] pb-5">
        <div className="min-w-0 space-y-2">
          <div className="flex items-center gap-2 text-xs text-[#888888]">
            <Link
              href="/meetings"
              className="inline-flex items-center gap-1 hover:text-white"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Meetings
            </Link>
            <span className="text-[#333333]">/</span>
            <span className="truncate font-mono text-[11px] text-[#666666]">
              {meeting.id.slice(0, 8)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="break-words text-2xl font-medium tracking-[-0.02em] text-white">
              {meeting.title}
            </h1>
            <MeetingStateBadge state={meeting.state} />
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs text-[#888888]">
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#a8a8a8]">
              <Clock className="h-3.5 w-3.5 text-[#666666]" aria-hidden="true" />
              {formatTimeRange(meeting.scheduledStart, meeting.scheduledEnd)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-[#666666]" aria-hidden="true" />
              {attendees.length} attendee{attendees.length === 1 ? '' : 's'}
            </span>
            {formattedEmailedAt ? (
              <span className="font-mono text-[11px] text-[#a8a8a8]">
                Recap emailed {formattedEmailedAt}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/live/${meeting.id}`}
            className="inline-flex h-9 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-3.5 text-xs font-medium text-white hover:bg-[#2a2a2a]"
          >
            <Radio className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
            Live Cockpit
          </Link>
          <button
            type="button"
            disabled={synthesizing}
            onClick={() => void handleResynthesize()}
            className="inline-flex h-9 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${synthesizing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {synthesizing ? 'Synthesizing…' : 'Re-Synthesize'}
          </button>
        </div>
      </div>

      {synthFeedback ? (
        <div
          role="status"
          className="rounded-[2px] border border-[#333333] bg-[#181818] px-4 py-2.5 font-mono text-xs text-white"
        >
          {synthFeedback}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-[2px] border border-[#e5484d]/40 bg-[#181818] px-4 py-2.5 text-xs text-[#e5484d]"
        >
          {error}
        </div>
      ) : null}

      {/* Executive TL;DR */}
      <section className="rounded-[2px] border border-[#333333] bg-[#181818] p-5">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
            Executive Summary
          </h2>
          {summary ? (
            <span className="font-mono text-[10px] text-[#a8a8a8]">SYNTHESIZED</span>
          ) : null}
        </div>
        {summary ? (
          <p className="break-words text-sm leading-relaxed text-white">{summary.tldr}</p>
        ) : (
          <p className="text-sm text-[#888888]">
            No post-call summary synthesized yet. Click <strong className="text-white">Re-Synthesize</strong>{' '}
            once the transcript is available.
          </p>
        )}
      </section>

      {/* Topics & Decisions */}
      {summary ? (
        <div className="grid gap-5 md:grid-cols-2">
          <section className="rounded-[2px] border border-[#222222] bg-[#181818] p-5">
            <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
              Topics Discussed ({summary.topicsJson.length})
            </h2>
            {summary.topicsJson.length === 0 ? (
              <p className="text-xs text-[#666666]">No topics extracted.</p>
            ) : (
              <div className="divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#0f0f0f]">
                {summary.topicsJson.map((topic, idx) => (
                  <div key={idx} className="p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="break-words text-xs font-medium text-white">
                        {topic.title}
                      </span>
                      {topic.timestampMs !== undefined ? (
                        <button
                          type="button"
                          onClick={() => setHighlightedTimestampMs(topic.timestampMs ?? null)}
                          className="shrink-0 rounded-[2px] border border-[#333333] bg-[#181818] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8] hover:border-[#4d6bff] hover:text-white"
                        >
                          {formatOffsetMs(topic.timestampMs)}
                        </button>
                      ) : null}
                    </div>
                    <p className="mt-1 break-words text-xs leading-relaxed text-[#a8a8a8]">
                      {topic.summary}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-[2px] border border-[#222222] bg-[#181818] p-5">
            <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
              Decisions Made ({summary.decisionsJson.length})
            </h2>
            {summary.decisionsJson.length === 0 ? (
              <p className="text-xs text-[#666666]">No explicit decisions logged.</p>
            ) : (
              <div className="divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#0f0f0f]">
                {summary.decisionsJson.map((decision, idx) => (
                  <div key={idx} className="p-3">
                    <div className="flex items-start justify-between gap-2">
                      <p className="break-words text-xs leading-relaxed text-white">
                        {decision.summary}
                      </p>
                      {decision.timestampMs !== undefined ? (
                        <button
                          type="button"
                          onClick={() => setHighlightedTimestampMs(decision.timestampMs ?? null)}
                          className="shrink-0 rounded-[2px] border border-[#333333] bg-[#181818] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8] hover:border-[#4d6bff] hover:text-white"
                        >
                          {formatOffsetMs(decision.timestampMs)}
                        </button>
                      ) : null}
                    </div>
                    {decision.owner ? (
                      <div className="mt-1 font-mono text-[11px] text-[#888888]">
                        owner: <span className="text-[#a8a8a8]">{decision.owner}</span>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Split Action Items: For Kunal vs Team */}
      <section className="space-y-3">
        <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
          <ListChecks className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
          Action Items
        </h2>
        <div className="grid gap-5 md:grid-cols-2">
          <ActionItemsColumn
            title="For Kunal"
            items={actionItems.kunal}
            updatingId={updatingActionId}
            onStatusChange={(id, status) => void handleActionStatusChange(id, status)}
          />
          <ActionItemsColumn
            title="Team"
            items={actionItems.team}
            updatingId={updatingActionId}
            onStatusChange={(id, status) => void handleActionStatusChange(id, status)}
          />
        </div>
      </section>

      {/* Deferred Follow-Ups Queue */}
      {deferredQuestions.length > 0 ? (
        <section className="rounded-[2px] border border-[#c99738]/40 bg-[#181818] p-5">
          <h2 className="mb-3 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#c99738]">
            <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
            Deferred Follow-Ups Needing Kunal’s Reply ({deferredQuestions.length})
          </h2>
          <div className="divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#0f0f0f]">
            {deferredQuestions.map((dq, idx) => (
              <div
                key={idx}
                className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="break-words font-medium text-white">{dq.question}</p>
                  {dq.askedBy ? (
                    <span className="text-[#888888]">Asked by {dq.askedBy}</span>
                  ) : null}
                </div>
                {dq.timestampMs !== undefined ? (
                  <button
                    type="button"
                    onClick={() => setHighlightedTimestampMs(dq.timestampMs ?? null)}
                    className="shrink-0 rounded-[2px] border border-[#c99738]/35 bg-[#181818] px-2 py-0.5 font-mono text-[11px] text-[#c99738] hover:bg-[#222222]"
                  >
                    @{formatOffsetMs(dq.timestampMs)}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Agent Reply Audit Log + Inline Correction */}
      <section className="space-y-3 rounded-[2px] border border-[#222222] bg-[#181818] p-5">
        <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#888888]">
          <Terminal className="h-3.5 w-3.5 text-[#4d6bff]" aria-hidden="true" />
          Agent Reply Audit Log ({agentTurns.length})
        </h2>
        {agentTurns.length === 0 ? (
          <p className="text-xs text-[#666666]">No agent replies recorded for this meeting.</p>
        ) : (
          <div className="space-y-3">
            {agentTurns.map((turn) => {
              const isCorrecting = correctingTurnId === turn.id;
              const successBanner = correctionSuccessByTurn[turn.id];
              const turnError = correctionErrorByTurn[turn.id];
              const correctionInputId = `turn-correction-${turn.id}`;
              return (
                <div
                  key={turn.id}
                  className="rounded-[2px] border border-[#222222] border-l-2 border-l-[#4d6bff] bg-[#0f0f0f] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <TierBadge tier={turn.tier} />
                      <span className="rounded-[2px] border border-[#2a2a2a] bg-[#222222] px-2 py-0.5 font-mono text-[10px] text-[#a8a8a8]">
                        {turn.channel} · {turn.status}
                      </span>
                      {turn.clefDecisionJson ? (
                        <span className="font-mono text-[11px] text-[#888888]">
                          cf/clef {(turn.clefDecisionJson.confidence * 100).toFixed(0)}%
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (isCorrecting) {
                          setCorrectingTurnId(null);
                        } else {
                          setCorrectingTurnId(turn.id);
                          setCorrectionDraft(turn.userCorrection ?? turn.spokenText ?? '');
                        }
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-2.5 text-xs font-medium text-white hover:bg-[#2a2a2a]"
                    >
                      <Pencil className="h-3 w-3 text-[#a8a8a8]" aria-hidden="true" />
                      {isCorrecting ? 'Cancel' : 'Correct this reply'}
                    </button>
                  </div>

                  {turn.spokenText ? (
                    <p className="mt-2.5 break-words text-sm leading-relaxed text-white">
                      {turn.spokenText}
                    </p>
                  ) : null}

                  {turn.citedChunkIds.length > 0 ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[#888888]">
                      <span>cited:</span>
                      {turn.citedChunkIds.map((cid) => (
                        <code
                          key={cid}
                          className="rounded-[2px] border border-[#222222] bg-[#000000] px-1.5 py-0.5 text-[#a8a8a8]"
                        >
                          {cid.slice(0, 8)}
                        </code>
                      ))}
                    </div>
                  ) : null}

                  {turn.userCorrection ? (
                    <div className="mt-3 rounded-[2px] border border-[#333333] bg-[#161616] px-3 py-2 text-xs text-[#a8a8a8]">
                      <div className="font-medium">
                        Owner Correction Saved (Indexed to Memory Vault)
                      </div>
                      <p className="mt-0.5 break-words text-white">{turn.userCorrection}</p>
                    </div>
                  ) : null}

                  {successBanner ? (
                    <div
                      role="status"
                      className="mt-2.5 flex items-center gap-1.5 font-mono text-[11px] text-white"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 text-[#4d6bff]" aria-hidden="true" />
                      {successBanner}
                    </div>
                  ) : null}

                  {turnError ? (
                    <div
                      role="alert"
                      className="mt-2.5 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
                    >
                      {turnError}
                    </div>
                  ) : null}

                  {isCorrecting ? (
                    <div className="mt-3 space-y-2.5 border-t border-[#222222] pt-3">
                      <label
                        htmlFor={correctionInputId}
                        className="block text-xs font-medium text-[#a8a8a8]"
                      >
                        Corrected fact or preferred reply
                      </label>
                      <textarea
                        id={correctionInputId}
                        rows={2}
                        maxLength={4000}
                        value={correctionDraft}
                        onChange={(e) => setCorrectionDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            void handleSaveCorrection(turn);
                          }
                        }}
                        placeholder="Enter the accurate fact or preferred wording…"
                        className="w-full rounded-[2px] border border-[#333333] bg-[#181818] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={correctionSaving || !correctionDraft.trim()}
                        onClick={() => void handleSaveCorrection(turn)}
                        className="h-8 rounded-[2px] bg-[#0007cd] px-3.5 text-xs font-medium text-white hover:bg-[#0c14e6] disabled:opacity-50"
                      >
                        {correctionSaving ? 'Saving…' : 'Save Correction to Memory Vault'}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Searchable Recessed Transcript + Single-Meeting Q&A */}
      <div className="grid gap-5 lg:grid-cols-12">
        <section className="flex flex-col overflow-hidden rounded-[2px] border border-[#222222] bg-[#000000] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] bg-[#181818] px-4 py-3">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-white">
              Transcript ({details.transcriptSegments.length})
            </h2>
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#666666]"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search transcript"
                value={transcriptQuery}
                onChange={(e) => setTranscriptQuery(e.target.value)}
                placeholder="Search transcript…"
                className="h-8 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] pl-8 pr-3 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>
          </div>

          <div className="max-h-[480px] space-y-2 overflow-y-auto bg-[#000000] p-4">
            {filteredSegments.length === 0 ? (
              <p className="py-8 text-center font-mono text-xs text-[#666666]">
                No transcript segments.
              </p>
            ) : (
              filteredSegments.map((seg) => {
                const isHighlighted =
                  highlightedTimestampMs !== null &&
                  Math.abs(seg.startedAtMs - highlightedTimestampMs) <= 10_000;
                return (
                  <div
                    key={seg.id}
                    id={`segment-${seg.id}`}
                    className={`rounded-[2px] border px-3.5 py-2.5 ${
                      isHighlighted
                        ? 'border-[#4d6bff] bg-[#161616]'
                        : 'border-[#1a1a1a] bg-[#0f0f0f]'
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <span className="font-medium text-white">{seg.speakerName}</span>
                      <span className="font-mono text-[11px] text-[#888888]">
                        {formatOffsetMs(seg.startedAtMs)}
                      </span>
                    </div>
                    <p className="break-words text-xs leading-relaxed text-[#d4d4d4]">{seg.text}</p>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="space-y-3 rounded-[2px] border border-[#222222] bg-[#181818] p-5 lg:col-span-5">
          <div className="flex items-center justify-between border-b border-[#222222] pb-3">
            <h2 className="text-sm font-medium text-white">Ask About This Meeting</h2>
            <span className="font-mono text-[10px] text-[#888888]">SCOPED Q&amp;A</span>
          </div>

          <form onSubmit={(e) => void handleAskMeeting(e)} className="space-y-2.5">
            <div>
              <textarea
                aria-label="Ask a question about this meeting"
                rows={3}
                maxLength={2000}
                value={qaQuestion}
                onChange={(e) => setQaQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void submitAskMeeting();
                  }
                }}
                placeholder="e.g., What did Priya say about the OAuth rollout?"
                className="w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 py-2 text-xs text-white placeholder:text-[#666666] focus:border-[#4d6bff] focus:outline-none"
              />
              <div className="mt-1 font-mono text-[10px] text-[#666666]">
                ⌘/Ctrl + Enter to submit
              </div>
            </div>
            <button
              type="submit"
              disabled={qaLoading || !qaQuestion.trim()}
              className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {qaLoading ? 'Asking…' : 'Ask This Meeting'}
            </button>
          </form>

          {qaError ? (
            <div
              role="alert"
              className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] p-2.5 text-xs text-[#e5484d]"
            >
              {qaError}
            </div>
          ) : null}

          {qaResult ? (
            <div className="space-y-2.5 rounded-[2px] border border-[#222222] bg-[#000000] p-3.5">
              <p className="whitespace-pre-line break-words text-xs leading-relaxed text-[#d4d4d4]">
                {qaResult.answer}
              </p>
              {qaResult.citations.length > 0 ? (
                <div className="space-y-1.5 border-t border-[#1a1a1a] pt-2.5">
                  {qaResult.citations.map((cit, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setHighlightedTimestampMs(cit.timestampMs ?? null)}
                      className="block w-full rounded-[2px] border border-[#222222] bg-[#181818] p-2.5 text-left text-xs transition-colors hover:border-[#333333]"
                    >
                      <div className="flex items-center justify-between text-[11px] text-white">
                        <span className="font-medium">{cit.speakerName ?? 'Transcript'}</span>
                        {cit.timestampMs !== undefined ? (
                          <span className="rounded-[2px] border border-[#333333] bg-[#000000] px-1.5 py-0.5 font-mono text-[10px] text-[#a8a8a8]">
                            @{formatOffsetMs(cit.timestampMs)}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex items-start gap-1.5 break-words text-[#888888]">
                        <Quote className="mt-0.5 h-3 w-3 shrink-0 text-[#666666]" aria-hidden="true" />
                        <span>{cit.quote}</span>
                      </div>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function ActionItemsColumn({
  title,
  items,
  updatingId,
  onStatusChange,
}: {
  title: string;
  items: MeetingDetailsResponse['actionItems']['all'];
  updatingId: string | null;
  onStatusChange: (id: string, status: ActionItemStatus) => void;
}) {
  return (
    <div className="rounded-[2px] border border-[#222222] bg-[#181818] p-4">
      <div className="mb-3 flex items-center justify-between border-b border-[#222222] pb-2.5">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#a8a8a8]">
          {title}
        </h3>
        <span className="font-mono text-xs text-[#888888]">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-[#666666]">No action items assigned.</p>
      ) : (
        <div className="space-y-2.5">
          {items.map((item) => (
            <div
              key={item.id}
              className="rounded-[2px] border border-[#222222] bg-[#0f0f0f] p-3"
            >
              <div className="min-w-0 space-y-1">
                <p
                  className={`break-words text-xs font-medium ${
                    item.status === 'done'
                      ? 'text-[#666666] line-through'
                      : item.status === 'dismissed'
                        ? 'text-[#666666]'
                        : 'text-white'
                  }`}
                >
                  {item.title}
                </p>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#888888]">
                  <span>{item.ownerName}</span>
                  {item.dueHint ? <span>· due: {item.dueHint}</span> : null}
                </div>
              </div>

              {item.sourceQuote ? (
                <p className="mt-1.5 break-words text-[11px] italic text-[#666666]">
                  “{item.sourceQuote}”
                </p>
              ) : null}

              <div className="mt-2.5 inline-flex rounded-[2px] border border-[#222222] bg-[#181818] p-0.5">
                {(['open', 'done', 'dismissed'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    aria-pressed={item.status === st}
                    disabled={updatingId === item.id}
                    onClick={() => onStatusChange(item.id, st)}
                    className={`rounded-[2px] px-2.5 py-0.5 text-[11px] font-medium capitalize transition-colors disabled:opacity-50 ${
                      item.status === st
                        ? st === 'done'
                          ? 'bg-[#2a2a2a] text-white'
                          : st === 'dismissed'
                            ? 'bg-[#2a2a2a] text-[#a8a8a8]'
                            : 'bg-[#0007cd] text-white'
                        : 'text-[#888888] hover:text-white'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
