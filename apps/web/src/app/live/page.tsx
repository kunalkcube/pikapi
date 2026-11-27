'use client';

import { ArrowRight, Radio, RefreshCw, Video } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { MeetingStateBadge } from '@/components/StatusBadges';
import { apiClient } from '@/lib/api-client';
import {
  formatTimeRange,
  isActiveCallState,
  type AdHocJoinMode,
  type MeetingItem,
} from '@/lib/types';
import { validateGoogleMeetUrl } from '@/lib/validation';

function LiveLauncherInner() {
  const router = useRouter();
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [quickUrl, setQuickUrl] = useState('');
  const [quickTitle, setQuickTitle] = useState('');
  const [quickMode, setQuickMode] = useState<AdHocJoinMode>('AUTO_ANSWER');
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);

  const triggerReload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [healthRes, meetingsRes] = await Promise.all([
          apiClient.getDelegateHealth().catch(() => null),
          apiClient.listMeetings({ filter: 'all', limit: 30 }),
        ]);
        if (!active) return;

        if (healthRes?.activeBot?.meetingId) {
          router.replace(`/live/${healthRes.activeBot.meetingId}`);
          return;
        }

        const liveMeeting = meetingsRes.meetings.find((m) => isActiveCallState(m.state));
        if (liveMeeting) {
          router.replace(`/live/${liveMeeting.id}`);
          return;
        }

        setMeetings(meetingsRes.meetings);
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
  }, [router, reloadNonce]);

  const handleQuickJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quickBusy) return;
    const validation = validateGoogleMeetUrl(quickUrl);
    if (!validation.ok) {
      setQuickError(validation.error);
      return;
    }

    setQuickBusy(true);
    setQuickError(null);
    try {
      const trimmedTitle = quickTitle.trim();
      const res = await apiClient.joinMeetNow({
        meetUrl: validation.normalizedUrl,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        mode: quickMode,
      });
      router.push(`/live/${res.meetingId}`);
    } catch (err) {
      setQuickError(err instanceof Error ? err.message : 'Failed to dispatch live Meet join');
    } finally {
      setQuickBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-medium leading-[1.15] tracking-[-0.02em] text-white">
            Live Cockpit
          </h1>
          <p className="mt-1 text-sm text-[#737373]">
            No active call running. Dispatch Pikapi to a Google Meet link or open a scheduled call.
          </p>
        </div>
        <span className="rounded-[2px] border border-[#222222] bg-[#161616] px-2.5 py-1 font-mono text-[11px] text-[#737373]">
          STANDBY
        </span>
      </div>

      {/* Instant Meet Dispatch */}
      <section
        aria-label="Quick Join Meet"
        className="rounded-[2px] border border-[#2a2a2a] border-t-2 border-t-[#0007cd] bg-[#161616] p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222222] pb-3.5">
          <h2 className="flex items-center gap-2 text-sm font-medium text-white">
            <Video className="h-4 w-4 text-[#a8a8a8]" aria-hidden="true" />
            Instant Meet Dispatch
          </h2>
          <span className="font-mono text-[11px] text-[#525252]">meet.google.com</span>
        </div>

        <form noValidate onSubmit={(e) => void handleQuickJoin(e)} className="mt-4 space-y-3">
          <div className="grid gap-3 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <label
                htmlFor="live-quick-meet-url"
                className="mb-1.5 block text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]"
              >
                Google Meet URL
              </label>
              <input
                id="live-quick-meet-url"
                type="url"
                required
                value={quickUrl}
                onChange={(e) => {
                  setQuickUrl(e.target.value);
                  if (quickError) setQuickError(null);
                }}
                placeholder="https://meet.google.com/abc-defg-hij"
                className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <div className="lg:col-span-3">
              <label
                htmlFor="live-quick-title"
                className="mb-1.5 block text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]"
              >
                Title (Optional)
              </label>
              <input
                id="live-quick-title"
                type="text"
                maxLength={200}
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="Ad-Hoc Sync"
                className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
              />
            </div>

            <div className="lg:col-span-2">
              <label
                htmlFor="live-quick-mode"
                className="mb-1.5 block text-[11px] font-medium uppercase tracking-[0.06em] text-[#737373]"
              >
                Mode
              </label>
              <select
                id="live-quick-mode"
                value={quickMode}
                onChange={(e) => setQuickMode(e.target.value as AdHocJoinMode)}
                className="h-9 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-2.5 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
              >
                <option value="AUTO_ANSWER">Auto-Answer</option>
                <option value="ASK_TO_SPEAK">Ask to Speak</option>
                <option value="OBSERVE_ONLY">Observe Only</option>
              </select>
            </div>

            <div className="flex items-end lg:col-span-2">
              <button
                type="submit"
                disabled={quickBusy || !quickUrl.trim()}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
              >
                <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                {quickBusy ? 'Joining…' : 'Launch'}
              </button>
            </div>
          </div>

          {quickError ? (
            <div
              role="alert"
              className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2 text-xs text-[#e5484d]"
            >
              {quickError}
            </div>
          ) : null}
        </form>
      </section>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[2px] border border-[#e5484d]/30 bg-[#161616] p-4 text-xs text-[#e5484d]"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={triggerReload}
            className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#222222] px-3 text-xs font-medium text-white hover:bg-[#2a2a2a]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      ) : loading ? (
        <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center font-mono text-xs text-[#737373]">
          Checking active delegate calls…
        </div>
      ) : meetings.length === 0 ? (
        <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center text-sm text-[#737373]">
          No meetings synced yet. Go to{' '}
          <Link href="/" className="text-white underline underline-offset-4 hover:text-[#a8a8a8]">
            Today
          </Link>{' '}
          to sync Google Calendar.
        </div>
      ) : (
        <section className="space-y-2.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
            Meetings ({meetings.length})
          </div>
          <div className="divide-y divide-[#222222] rounded-[2px] border border-[#222222] bg-[#161616]">
            {meetings.map((meeting) => {
              const isCompleted =
                meeting.state === 'READY' || meeting.state === 'POST_PROCESSING';
              return (
                <div
                  key={meeting.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-[#1b1b1b]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-white">
                        {meeting.title}
                      </span>
                      <MeetingStateBadge state={meeting.state} />
                    </div>
                    <div className="mt-1 font-mono text-xs text-[#737373]">
                      {formatTimeRange(meeting.scheduledStart, meeting.scheduledEnd)}
                    </div>
                  </div>
                  {isCompleted ? (
                    <Link
                      href={`/meetings/${meeting.id}`}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                    >
                      View Recap
                      <ArrowRight className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                    </Link>
                  ) : (
                    <Link
                      href={`/live/${meeting.id}`}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                    >
                      <Radio className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
                      Open Cockpit
                      <ArrowRight className="h-3.5 w-3.5 text-[#737373]" aria-hidden="true" />
                    </Link>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

export default function LiveIndexPage() {
  return (
    <AppShell>
      <LiveLauncherInner />
    </AppShell>
  );
}
