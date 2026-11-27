'use client';

import { Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { PikapiLogo } from '@/components/PikapiLogo';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { sanitizeReturnPath } from '@/lib/validation';

const CAPABILITY_PANES = [
  {
    index: '01',
    module: 'CALENDAR_SYNC',
    status: 'ARMED',
    lines: [
      'sync --source google-calendar',
      'arm  --window T-15m --brief auto',
      'mode --default shadow_notetaker',
    ],
  },
  {
    index: '02',
    module: 'VOICE_PIPELINE',
    status: 'LIVE',
    lines: [
      'stt  deepgram.diarize(pcm_16k)',
      'tts  fish_audio.stream(voice_id)',
      'ctrl mute | unmute | leave',
    ],
  },
  {
    index: '03',
    module: 'GROUNDED_RAG',
    status: 'GUARDED',
    lines: [
      'rag  pgvector + bm25 (rrf_k=60)',
      'tier 1:fact 2:approve 3:redact',
      'wall drop(restricted, never_say)',
    ],
  },
  {
    index: '04',
    module: 'POST_CALL_SYNC',
    status: 'INDEXED',
    lines: [
      'out  tldr + decisions + actions',
      'qa   cross_meeting.cite(@mm:ss)',
      'mem  turn.correct -> vault.index',
    ],
  },
] as const;

function LoginFormInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = sanitizeReturnPath(searchParams.get('next'));

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError(null);

    try {
      await apiClient.login({
        email: email.trim() || undefined,
        password,
      });
      router.replace(returnTo);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('Unable to sign in. Verify your credentials and API connection.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="spotlight-hero flex min-h-screen flex-col bg-[#0f0f0f] text-white">
      <header className="border-b border-[#222222]">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between px-4 lg:px-6">
          <PikapiLogo size={28} />
          <span className="rounded-[2px] border border-[#222222] bg-[#161616] px-2.5 py-1 font-mono text-[11px] text-[#737373]">
            DELEGATE CONSOLE
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1200px] flex-1 items-center px-4 py-12 lg:px-6">
        <div className="grid w-full items-center gap-10 lg:grid-cols-12 lg:gap-12">
          <div className="space-y-6 lg:col-span-7">
            <div className="space-y-3">
              <div className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#737373]">
                Single-Owner Delegate Runtime
              </div>
              <h1 className="text-[36px] font-medium leading-[1.08] tracking-[-0.03em] text-white sm:text-[48px]">
                Pikapi Cockpit
              </h1>
              <p className="max-w-xl text-sm leading-relaxed text-[#a8a8a8] sm:text-[15px]">
                Control live Google Meet participation, Tier-2 commitment approvals, grounded
                vault memory, and post-call synthesis.
              </p>
            </div>

            <div className="rounded-[2px] border border-[#222222] bg-[#000000] p-3">
              <div className="mb-2.5 flex items-center justify-between border-b border-[#1f1f1f] px-1 pb-2 font-mono text-[11px] text-[#737373]">
                <span>pikapi-runtime · pipeline</span>
                <span className="inline-flex items-center gap-1.5 text-[#a8a8a8]">
                  <span className="h-1.5 w-1.5 rounded-[1px] bg-[#4d6bff]" aria-hidden="true" />
                  self-hosted
                </span>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {CAPABILITY_PANES.map((pane) => (
                  <div
                    key={pane.index}
                    className="rounded-[2px] border border-[#222222] bg-[#161616] p-3.5"
                  >
                    <div className="mb-2 flex items-center justify-between font-mono text-[11px]">
                      <span className="text-white">
                        <span className="text-[#525252]">{pane.index}/</span> {pane.module}
                      </span>
                      <span className="rounded-[2px] border border-[#2a2a2a] bg-[#202020] px-1.5 py-0.5 text-[10px] text-[#a8a8a8]">
                        {pane.status}
                      </span>
                    </div>
                    <div className="space-y-1 font-mono text-[11px] leading-relaxed text-[#a8a8a8]">
                      {pane.lines.map((line) => (
                        <div key={line} className="truncate">
                          <span className="mr-1.5 text-[#525252]">$</span>
                          {line}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="lg:col-span-5">
            <div className="rounded-[2px] border border-[#2a2a2a] bg-[#161616] p-6 sm:p-8">
              <div className="border-b border-[#222222] pb-5">
                <h2 className="text-xl font-medium tracking-[-0.02em] text-white">
                  Sign in to Cockpit
                </h2>
                <p className="mt-1 text-xs text-[#737373]">
                  Owner credentials required for live delegate controls.
                </p>
              </div>

              <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
                <div>
                  <label
                    htmlFor="owner-email"
                    className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                  >
                    Owner Email <span className="text-[#525252]">(optional)</span>
                  </label>
                  <div className="relative">
                    <Mail
                      className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-[#525252]"
                      aria-hidden="true"
                    />
                    <input
                      id="owner-email"
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (error) setError(null);
                      }}
                      placeholder="you@company.com"
                      className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] pl-9 pr-3 text-sm text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="owner-password"
                    className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                  >
                    Dashboard Password
                  </label>
                  <div className="relative">
                    <Lock
                      className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-[#525252]"
                      aria-hidden="true"
                    />
                    <input
                      id="owner-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (error) setError(null);
                      }}
                      placeholder="Enter dashboard password"
                      className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] pl-9 pr-10 text-sm text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute right-2 top-2 rounded-[2px] p-1 text-[#737373] hover:text-white focus:outline-none focus-visible:ring-1 focus-visible:ring-[#4d6bff]"
                    >
                      {showPassword ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                {error ? (
                  <div
                    role="alert"
                    className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2.5 text-xs text-[#e5484d]"
                  >
                    {error}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={submitting || !password}
                  className="h-10 w-full rounded-[2px] bg-[#0007cd] px-4 text-sm font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting ? 'Signing in…' : 'Sign in to Cockpit'}
                </button>
              </form>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#0f0f0f] px-4 font-mono text-xs text-[#737373]">
          Loading sign-in…
        </div>
      }
    >
      <LoginFormInner />
    </Suspense>
  );
}
