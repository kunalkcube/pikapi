'use client';

import {
  Activity,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FlaskConical,
  KeyRound,
  LogOut,
  Menu,
  MessageSquareText,
  Radio,
  RefreshCw,
  ShieldCheck,
  Vault,
  Video,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { PikapiLogo } from '@/components/PikapiLogo';
import { apiClient, ApiClientError } from '@/lib/api-client';
import type {
  AdHocJoinMode,
  DelegateHealthResponse,
  DryRunJobStatus,
  DryRunResult,
  GoogleOAuthStatus,
  ReAuthPortalStatus,
  ServiceProbeStatus,
} from '@/lib/types';
import {
  formatSafeTime,
  isSafeHttpUrl,
  sanitizeReturnPath,
  validateGoogleMeetUrl,
} from '@/lib/validation';

interface AppShellProps {
  children: ReactNode;
  activeMeetingId?: string | null;
}

const NAV_ITEMS = [
  { href: '/', label: 'Today', icon: Calendar },
  { href: '/live', label: 'Live Cockpit', icon: Radio },
  { href: '/meetings', label: 'Meetings', icon: MessageSquareText },
  { href: '/vault', label: 'Context Vault', icon: Vault },
] as const;

const MAX_DRY_RUN_POLL_ERRORS = 3;

function ProbeCell({
  name,
  probe,
}: {
  name: string;
  probe: ServiceProbeStatus | undefined;
}) {
  if (!probe) {
    return (
      <div
        aria-label={`${name}: unknown`}
        className="flex items-center justify-between gap-2 rounded-[2px] border border-[#1f1f1f] bg-[#0f0f0f] px-2.5 py-2"
      >
        <span className="flex items-center gap-2 text-xs text-[#737373]">
          <span className="h-1.5 w-1.5 rounded-[1px] bg-[#525252]" aria-hidden="true" />
          {name}
        </span>
        <span className="font-mono text-[11px] text-[#525252]">--</span>
      </div>
    );
  }

  const ok = probe.configured && probe.ok;
  const warn = !probe.configured;
  const statusLabel = ok ? 'healthy' : warn ? 'unconfigured' : 'degraded';
  const pipClass = ok ? 'bg-[#ffffff]' : warn ? 'bg-[#c99738]' : 'bg-[#e5484d]';
  const metricText = ok
    ? probe.latencyMs !== undefined
      ? `${probe.latencyMs}ms`
      : 'OK'
    : warn
      ? 'UNSET'
      : 'ERR';
  const metricColor = ok ? 'text-[#a8a8a8]' : warn ? 'text-[#c99738]' : 'text-[#e5484d]';

  return (
    <div
      title={probe.error ?? (probe.latencyMs !== undefined ? `${probe.latencyMs}ms` : statusLabel)}
      aria-label={`${name}: ${statusLabel}`}
      className="flex items-center justify-between gap-2 rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-2.5 py-2"
    >
      <span className="flex items-center gap-2 text-xs text-white">
        <span className={`h-1.5 w-1.5 rounded-[1px] ${pipClass}`} aria-hidden="true" />
        {name}
      </span>
      <span className={`font-mono text-[11px] ${metricColor}`}>{metricText}</span>
    </div>
  );
}

export function AppShell({ children, activeMeetingId }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();

  const [authChecked, setAuthChecked] = useState(false);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const [oauthStatus, setOauthStatus] = useState<GoogleOAuthStatus | null>(null);
  const [health, setHealth] = useState<DelegateHealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Re-auth modal state
  const [reauthOpen, setReauthOpen] = useState(false);
  const [reauthStatus, setReauthStatus] = useState<ReAuthPortalStatus | null>(null);
  const [reauthLoading, setReauthLoading] = useState(false);
  const [reauthBusy, setReauthBusy] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);

  // Join Meet Now modal state
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinUrl, setJoinUrl] = useState('');
  const [joinTitle, setJoinTitle] = useState('');
  const [joinMode, setJoinMode] = useState<AdHocJoinMode>('AUTO_ANSWER');
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  // Dry-run modal state
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [dryRunUrl, setDryRunUrl] = useState('');
  const [dryRunLeaveMs, setDryRunLeaveMs] = useState(15000);
  const [dryRunSendChat, setDryRunSendChat] = useState(false);
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null);
  const [dryRunStatus, setDryRunStatus] = useState<DryRunJobStatus | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);

  const lastRefreshedDryRunJobRef = useRef<string | null>(null);
  const redirectingToLoginRef = useRef(false);
  const joinUrlInputRef = useRef<HTMLInputElement | null>(null);
  const dryRunUrlInputRef = useRef<HTMLInputElement | null>(null);
  const statusPopoverRef = useRef<HTMLDivElement | null>(null);

  const redirectToLogin = useCallback(() => {
    if (redirectingToLoginRef.current) return;
    redirectingToLoginRef.current = true;
    const currentSearch = typeof window !== 'undefined' ? window.location.search : '';
    const target = sanitizeReturnPath(`${pathname}${currentSearch}`);
    const loginHref = target !== '/' ? `/login?next=${encodeURIComponent(target)}` : '/login';
    router.replace(loginHref);
  }, [pathname, router]);

  const refreshBanner = useCallback(async () => {
    setHealthLoading(true);
    setBannerError(null);
    try {
      const [oauth, delegateHealth] = await Promise.all([
        apiClient.getGoogleOAuthStatus(),
        apiClient.getDelegateHealth(),
      ]);
      setOauthStatus(oauth);
      setHealth(delegateHealth);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401 && err.code !== 'NEEDS_AUTH') {
        redirectToLogin();
        return;
      }
      setBannerError(err instanceof Error ? err.message : 'Failed to refresh system status');
    } finally {
      setHealthLoading(false);
    }
  }, [redirectToLogin]);

  useEffect(() => {
    let active = true;
    redirectingToLoginRef.current = false;
    apiClient.setOnUnauthorized(() => {
      redirectToLogin();
    });

    async function bootstrap() {
      try {
        const session = await apiClient.getSession();
        if (!active) return;
        if (!session.authenticated) {
          redirectToLogin();
          return;
        }
        setUserEmail(session.user?.email ?? null);
        setAuthChecked(true);
        await refreshBanner();
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiClientError && err.status === 401) {
          redirectToLogin();
          return;
        }
        setAuthChecked(true);
      }
    }

    void bootstrap();
    return () => {
      active = false;
      apiClient.setOnUnauthorized(undefined);
    };
  }, [redirectToLogin, refreshBanner]);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        statusPopoverRef.current &&
        !statusPopoverRef.current.contains(event.target as Node)
      ) {
        setStatusMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [statusMenuOpen]);

  useEffect(() => {
    const anyOverlayOpen =
      joinOpen || reauthOpen || dryRunOpen || mobileNavOpen || statusMenuOpen;
    if (!anyOverlayOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (joinOpen && !joinBusy) {
        event.preventDefault();
        setJoinOpen(false);
      } else if (reauthOpen && !reauthBusy) {
        event.preventDefault();
        setReauthOpen(false);
      } else if (dryRunOpen && !dryRunBusy) {
        event.preventDefault();
        setDryRunOpen(false);
      } else if (statusMenuOpen) {
        event.preventDefault();
        setStatusMenuOpen(false);
      } else if (mobileNavOpen) {
        event.preventDefault();
        setMobileNavOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    dryRunBusy,
    dryRunOpen,
    joinBusy,
    joinOpen,
    mobileNavOpen,
    reauthBusy,
    reauthOpen,
    statusMenuOpen,
  ]);

  useEffect(() => {
    if (joinOpen) {
      joinUrlInputRef.current?.focus();
    }
  }, [joinOpen]);

  useEffect(() => {
    if (dryRunOpen) {
      dryRunUrlInputRef.current?.focus();
    }
  }, [dryRunOpen]);

  useEffect(() => {
    if (!reauthOpen) return;
    let cancelled = false;
    setReauthLoading(true);
    apiClient
      .getReauthStatus()
      .then((status) => {
        if (!cancelled) {
          setReauthStatus(status);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setReauthError(
            err instanceof Error ? err.message : 'Failed to check re-auth portal status',
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setReauthLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [reauthOpen]);

  useEffect(() => {
    if (!dryRunOpen || !dryRunResult?.jobId) return;
    if (dryRunStatus?.state === 'completed' || dryRunStatus?.state === 'failed') return;

    let cancelled = false;
    let consecutiveErrors = 0;
    let timer: ReturnType<typeof setInterval> | null = null;

    const poll = async () => {
      try {
        const status = await apiClient.getDryRunStatus(dryRunResult.jobId);
        if (cancelled) return;
        consecutiveErrors = 0;
        setDryRunStatus(status);
        if (
          (status.state === 'completed' || status.state === 'failed') &&
          lastRefreshedDryRunJobRef.current !== dryRunResult.jobId
        ) {
          lastRefreshedDryRunJobRef.current = dryRunResult.jobId;
          void refreshBanner();
        }
      } catch (err) {
        if (cancelled) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_DRY_RUN_POLL_ERRORS) {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          setDryRunError(
            err instanceof Error
              ? `Unable to poll dry-run status: ${err.message}`
              : 'Unable to poll dry-run status after multiple attempts',
          );
        }
      }
    };

    void poll();
    timer = setInterval(() => {
      void poll();
    }, 2000);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [dryRunOpen, dryRunResult?.jobId, dryRunStatus?.state, refreshBanner]);

  const handleConnectGoogle = async () => {
    try {
      setBannerError(null);
      const { authUrl } = await apiClient.connectGoogleOAuth();
      if (!isSafeHttpUrl(authUrl)) {
        setBannerError('Received an invalid Google OAuth redirect URL.');
        return;
      }
      window.location.assign(authUrl);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to start Google OAuth');
    }
  };

  const handleLogout = async () => {
    await apiClient.logout().catch(() => undefined);
    router.replace('/login');
  };

  const handleStartReauth = async () => {
    setReauthBusy(true);
    setReauthError(null);
    try {
      const status = await apiClient.controlReauthPortal({ action: 'start' });
      setReauthStatus(status);
    } catch (err) {
      setReauthError(err instanceof Error ? err.message : 'Unable to start noVNC re-auth portal');
    } finally {
      setReauthBusy(false);
    }
  };

  const handleStopReauth = async () => {
    setReauthBusy(true);
    setReauthError(null);
    try {
      const status = await apiClient.controlReauthPortal({ action: 'stop' });
      setReauthStatus(status);
      await refreshBanner();
    } catch (err) {
      setReauthError(err instanceof Error ? err.message : 'Unable to stop noVNC re-auth portal');
    } finally {
      setReauthBusy(false);
    }
  };

  const handleJoinNowSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (joinBusy) return;
    const validation = validateGoogleMeetUrl(joinUrl);
    if (!validation.ok) {
      setJoinError(validation.error);
      return;
    }

    setJoinBusy(true);
    setJoinError(null);
    try {
      const trimmedTitle = joinTitle.trim();
      const res = await apiClient.joinMeetNow({
        meetUrl: validation.normalizedUrl,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        mode: joinMode,
      });
      setJoinOpen(false);
      setJoinUrl('');
      setJoinTitle('');
      void refreshBanner();
      router.push(`/live/${res.meetingId}`);
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Failed to dispatch live Meet join');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleDryRunSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (dryRunBusy) return;
    const validation = validateGoogleMeetUrl(dryRunUrl);
    if (!validation.ok) {
      setDryRunError(validation.error);
      return;
    }
    const clampedLeaveMs = Math.min(120_000, Math.max(5_000, Number(dryRunLeaveMs) || 15_000));

    setDryRunBusy(true);
    setDryRunError(null);
    setDryRunResult(null);
    setDryRunStatus(null);
    lastRefreshedDryRunJobRef.current = null;
    try {
      const result = await apiClient.triggerDryRun({
        meetUrl: validation.normalizedUrl,
        leaveAfterMs: clampedLeaveMs,
        sendTestChat: dryRunSendChat,
      });
      setDryRunResult(result);
    } catch (err) {
      setDryRunError(err instanceof Error ? err.message : 'Dry-run enqueue failed');
    } finally {
      setDryRunBusy(false);
    }
  };

  const openReauthModal = () => {
    setStatusMenuOpen(false);
    setMobileNavOpen(false);
    setReauthError(null);
    setReauthOpen(true);
  };

  const openJoinModal = () => {
    setStatusMenuOpen(false);
    setMobileNavOpen(false);
    setJoinError(null);
    setJoinOpen(true);
  };

  const openDryRunModal = () => {
    setStatusMenuOpen(false);
    setMobileNavOpen(false);
    setDryRunError(null);
    setDryRunResult(null);
    setDryRunStatus(null);
    lastRefreshedDryRunJobRef.current = null;
    setDryRunOpen(true);
  };

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0f0f0f] px-4 text-[#a8a8a8]">
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-3 rounded-[2px] border border-[#222222] bg-[#161616] px-5 py-3 text-sm"
        >
          <Activity className="h-4 w-4 animate-spin text-[#4d6bff]" aria-hidden="true" />
          <span className="font-mono text-xs text-[#a8a8a8]">Verifying Pikapi session…</span>
        </div>
      </div>
    );
  }

  const delegateStatus = health?.delegate.status ?? 'unknown';
  const delegateEmail =
    health?.delegate.delegateEmail ?? oauthStatus?.delegateEmail ?? 'delegate';
  const activeBot = health?.activeBot;
  const resolvedLiveMeetingId = activeMeetingId ?? activeBot?.meetingId ?? null;

  const oauthConnected = Boolean(oauthStatus?.connected && !oauthStatus.needsAuth);
  const oauthNeedsAttention = oauthStatus !== null && !oauthConnected;
  const delegateExpired = delegateStatus === 'expired';

  const probeEntries: Array<ServiceProbeStatus | undefined> = health?.connectivity
    ? [
        health.connectivity.verloc,
        health.connectivity.deepgram,
        health.connectivity.fishAudio,
        health.connectivity.redis,
      ]
    : [];
  const totalProbes = probeEntries.length;
  const healthyProbes = probeEntries.filter((p) => p && p.configured && p.ok).length;
  const hasDegradedProbe = probeEntries.some((p) => p && (!p.configured || !p.ok));

  const overallSeverity: 'healthy' | 'warning' | 'error' =
    delegateExpired || probeEntries.some((p) => p && p.configured && !p.ok)
      ? 'error'
      : oauthNeedsAttention || hasDegradedProbe
        ? 'warning'
        : 'healthy';

  const statusTriggerLabel =
    overallSeverity === 'error'
      ? delegateExpired
        ? 'Delegate Expired'
        : `${healthyProbes}/${totalProbes} Healthy`
      : oauthNeedsAttention
        ? 'Needs Auth'
        : totalProbes > 0
          ? `${healthyProbes}/${totalProbes} Healthy`
          : 'System OK';

  const statusPipClass =
    overallSeverity === 'healthy'
      ? 'bg-[#ffffff]'
      : overallSeverity === 'warning'
        ? 'bg-[#c99738]'
        : 'bg-[#e5484d]';

  const dryRunReport = dryRunStatus?.report ?? null;
  const dryRunCompletedWithoutReport =
    dryRunStatus?.state === 'completed' && dryRunReport === null;
  const dryRunFailureText =
    dryRunReport?.error ??
    (dryRunStatus?.state === 'failed'
      ? (dryRunStatus.failedReason ?? 'Dry-run worker job failed')
      : null);
  const dryRunNeedsAuth =
    dryRunFailureText !== null &&
    /sign[- ]?in|re-auth|accounts\.google\.com|can't join this video call|NEEDS_AUTH/i.test(
      dryRunFailureText,
    );

  const safeReauthUrl =
    reauthStatus?.url && isSafeHttpUrl(reauthStatus.url) ? reauthStatus.url : null;
  const formattedReauthExpires = formatSafeTime(reauthStatus?.expiresAt);

  return (
    <div className="flex min-h-screen flex-col bg-[#0f0f0f] text-white">
      {/* Monolithic 64px Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-[#222222] bg-[#0f0f0f]">
        <div className="mx-auto flex h-16 max-w-[1280px] items-center justify-between gap-3 px-4 lg:px-6">
          {/* Left: Mobile Trigger + Brand Logo + Primary Nav */}
          <div className="flex min-w-0 items-center gap-4 lg:gap-7">
            <button
              type="button"
              aria-label="Open navigation"
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
              className="inline-flex h-9 w-9 items-center justify-center rounded-[2px] border border-[#222222] bg-[#161616] text-[#a8a8a8] transition-colors hover:border-[#333333] hover:text-white md:hidden"
            >
              <Menu className="h-4 w-4" aria-hidden="true" />
            </button>

            <Link
              href="/"
              className="flex shrink-0 items-center rounded-[2px] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#4d6bff]"
            >
              <PikapiLogo size={28} />
            </Link>

            <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
              {NAV_ITEMS.map((item) => {
                const href =
                  item.href === '/live' && resolvedLiveMeetingId
                    ? `/live/${resolvedLiveMeetingId}`
                    : item.href;
                const active =
                  item.href === '/'
                    ? pathname === '/'
                    : pathname === item.href ||
                      pathname.startsWith(`${item.href}/`) ||
                      (item.href === '/live' && Boolean(activeMeetingId));
                return (
                  <Link
                    key={item.href}
                    href={href}
                    aria-current={active ? 'page' : undefined}
                    className={`inline-flex h-9 items-center gap-2 rounded-[2px] px-3 text-[13px] font-medium transition-colors ${
                      active
                        ? 'border border-[#2a2a2a] bg-[#181818] text-white'
                        : 'border border-transparent text-[#a8a8a8] hover:bg-[#161616] hover:text-white'
                    }`}
                  >
                    <span>{item.label}</span>
                    {item.href === '/live' && (activeBot || activeMeetingId) ? (
                      <span
                        className="h-1.5 w-1.5 animate-pulse rounded-[1px] bg-[#4d6bff]"
                        aria-label="Live call active"
                      />
                    ) : null}
                  </Link>
                );
              })}
            </nav>
          </div>

          {/* Right: System Status Popover + Primary Join Meet CTA + Sign Out */}
          <div className="flex shrink-0 items-center gap-2">
            <div ref={statusPopoverRef} className="relative">
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={statusMenuOpen}
                aria-label="System status and controls"
                onClick={() => setStatusMenuOpen((prev) => !prev)}
                className={`inline-flex h-9 items-center gap-2 rounded-[2px] border px-3 text-xs font-medium transition-colors ${
                  statusMenuOpen
                    ? 'border-[#333333] bg-[#222222] text-white'
                    : 'border-[#222222] bg-[#161616] text-[#a8a8a8] hover:border-[#333333] hover:text-white'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-[1px] ${statusPipClass}`} aria-hidden="true" />
                <span className="hidden font-mono text-[11px] sm:inline">{statusTriggerLabel}</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 text-[#737373] transition-transform ${
                    statusMenuOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {statusMenuOpen ? (
                <div
                  role="dialog"
                  aria-label="System status panel"
                  className="fixed inset-x-4 top-[72px] z-40 rounded-[2px] border border-[#333333] bg-[#161616] p-4 sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-[340px]"
                >
                  <div className="flex items-center justify-between border-b border-[#222222] pb-3">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                      System Telemetry
                    </span>
                    <button
                      type="button"
                      aria-label="Refresh system health"
                      onClick={() => void refreshBanner()}
                      disabled={healthLoading}
                      className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#2a2a2a] bg-[#202020] px-2 py-1 text-[11px] font-medium text-[#a8a8a8] hover:text-white disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${healthLoading ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      Refresh
                    </button>
                  </div>

                  {/* OAuth & Delegate Rows */}
                  <div className="mt-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-3 py-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-[#737373]">
                          Google Workspace OAuth
                        </div>
                        <div
                          className={`mt-0.5 flex items-center gap-1.5 text-xs font-medium ${
                            oauthConnected ? 'text-white' : 'text-[#c99738]'
                          }`}
                        >
                          {oauthConnected ? (
                            <>
                              <CheckCircle2
                                className="h-3.5 w-3.5 shrink-0 text-[#4d6bff]"
                                aria-hidden="true"
                              />
                              Google Workspace Connected
                            </>
                          ) : (
                            <>
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              Needs Auth
                            </>
                          )}
                        </div>
                      </div>
                      {!oauthConnected ? (
                        <button
                          type="button"
                          onClick={() => void handleConnectGoogle()}
                          className="shrink-0 rounded-[2px] bg-[#0007cd] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#0c14e6]"
                        >
                          Connect
                        </button>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-3 py-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] text-[#737373]">
                          {delegateEmail}
                        </div>
                        <div
                          className={`mt-0.5 flex items-center gap-1.5 text-xs font-medium ${
                            delegateStatus === 'valid'
                              ? 'text-white'
                              : delegateStatus === 'expired'
                                ? 'text-[#e5484d]'
                                : 'text-[#a8a8a8]'
                          }`}
                        >
                          <ShieldCheck
                            className={`h-3.5 w-3.5 shrink-0 ${
                              delegateStatus === 'valid' ? 'text-[#4d6bff]' : ''
                            }`}
                            aria-hidden="true"
                          />
                          Delegate Session:{' '}
                          {delegateStatus === 'valid'
                            ? 'Valid'
                            : delegateStatus === 'expired'
                              ? 'Expired'
                              : 'Unknown'}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Service Probes 2x2 Recessed Terminal Grid */}
                  <div className="mt-3">
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                      Service Probes
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 rounded-[2px] border border-[#222222] bg-[#000000] p-2">
                      <ProbeCell name="verloc" probe={health?.connectivity?.verloc} />
                      <ProbeCell name="Deepgram" probe={health?.connectivity?.deepgram} />
                      <ProbeCell name="Fish Audio" probe={health?.connectivity?.fishAudio} />
                      <ProbeCell name="Redis" probe={health?.connectivity?.redis} />
                    </div>
                  </div>

                  {/* Operational Tools */}
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[#222222] pt-3">
                    <button
                      type="button"
                      onClick={openReauthModal}
                      className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-2.5 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
                      Re-Auth Portal
                    </button>
                    <button
                      type="button"
                      onClick={openDryRunModal}
                      className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-2.5 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
                    >
                      <FlaskConical className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
                      Test Meet Join
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              onClick={openJoinModal}
              className="inline-flex h-9 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3]"
            >
              <Video className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Join Meet</span>
            </button>

            <button
              type="button"
              title={userEmail ? `Signed in as ${userEmail}` : 'Sign out'}
              aria-label="Sign out"
              onClick={() => void handleLogout()}
              className="hidden h-9 items-center gap-1.5 rounded-[2px] border border-[#222222] bg-[#161616] px-2.5 text-xs font-medium text-[#a8a8a8] transition-colors hover:border-[#333333] hover:text-white sm:inline-flex"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden lg:inline">Sign out</span>
            </button>
          </div>
        </div>

        {/* Inline Actionable Alert Strip: OAuth Disconnected */}
        {oauthNeedsAttention ? (
          <div className="border-t border-[#222222] bg-[#161616]">
            <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs lg:px-6">
              <div className="flex items-center gap-2 text-[#c99738]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Google Workspace OAuth requires authentication to sync Calendar, Drive, and Gmail.
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleConnectGoogle()}
                className="rounded-[2px] bg-[#0007cd] px-3 py-1 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3]"
              >
                Connect Google
              </button>
            </div>
          </div>
        ) : null}

        {/* Inline Actionable Alert Strip: Delegate Session Expired */}
        {delegateExpired ? (
          <div className="border-t border-[#e5484d]/30 bg-[#161616]">
            <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs lg:px-6">
              <div className="flex items-center gap-2 text-[#e5484d]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Delegate browser session expired (<code className="font-mono">{delegateEmail}</code>
                  ). Re-authenticate via noVNC before joining calls.
                </span>
              </div>
              <button
                type="button"
                onClick={openReauthModal}
                className="inline-flex items-center gap-1.5 rounded-[2px] border border-[#333333] bg-[#202020] px-3 py-1 text-xs font-medium text-white hover:bg-[#2a2a2a]"
              >
                <KeyRound className="h-3 w-3" aria-hidden="true" />
                Open Re-Auth Portal
              </button>
            </div>
          </div>
        ) : null}

        {/* Transient System Error Banner */}
        {bannerError ? (
          <div role="alert" className="border-t border-[#e5484d]/30 bg-[#161616]">
            <div className="mx-auto flex max-w-[1280px] items-center justify-between gap-2 px-4 py-2 text-xs text-[#e5484d] lg:px-6">
              <span>{bannerError}</span>
              <button
                type="button"
                aria-label="Dismiss system status error"
                onClick={() => setBannerError(null)}
                className="rounded-[2px] p-1 text-[#e5484d] hover:bg-[#222222]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : null}
      </header>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          className="fixed inset-0 z-50 flex md:hidden"
        >
          <div
            className="fixed inset-0 bg-black/80"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-10 flex w-72 max-w-[85vw] flex-col border-r border-[#222222] bg-[#161616] p-4">
            <div className="mb-4 flex items-center justify-between border-b border-[#222222] pb-3">
              <PikapiLogo size={24} wordmarkClassName="text-sm font-medium text-white" />
              <button
                type="button"
                aria-label="Close navigation"
                onClick={() => setMobileNavOpen(false)}
                className="rounded-[2px] p-1 text-[#737373] hover:bg-[#222222] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <nav aria-label="Mobile navigation" className="flex-1 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const href =
                  item.href === '/live' && resolvedLiveMeetingId
                    ? `/live/${resolvedLiveMeetingId}`
                    : item.href;
                const active =
                  item.href === '/'
                    ? pathname === '/'
                    : pathname === item.href ||
                      pathname.startsWith(`${item.href}/`) ||
                      (item.href === '/live' && Boolean(activeMeetingId));
                return (
                  <Link
                    key={item.href}
                    href={href}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMobileNavOpen(false)}
                    className={`flex items-center justify-between rounded-[2px] px-3 py-2 text-sm font-medium ${
                      active
                        ? 'border border-[#333333] bg-[#222222] text-white'
                        : 'text-[#a8a8a8] hover:bg-[#202020] hover:text-white'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                      {item.label}
                    </span>
                    {item.href === '/live' && (activeBot || activeMeetingId) ? (
                      <span className="h-1.5 w-1.5 animate-pulse rounded-[1px] bg-[#4d6bff]" />
                    ) : null}
                  </Link>
                );
              })}

              <div className="mt-4 space-y-1.5 border-t border-[#222222] pt-4">
                <div className="px-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#737373]">
                  Operations
                </div>
                <button
                  type="button"
                  onClick={openReauthModal}
                  className="flex w-full items-center gap-2.5 rounded-[2px] px-3 py-2 text-xs font-medium text-[#a8a8a8] hover:bg-[#222222] hover:text-white"
                >
                  <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                  Re-Auth Portal
                </button>
                <button
                  type="button"
                  onClick={openDryRunModal}
                  className="flex w-full items-center gap-2.5 rounded-[2px] px-3 py-2 text-xs font-medium text-[#a8a8a8] hover:bg-[#222222] hover:text-white"
                >
                  <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                  Test Meet Join
                </button>
              </div>
            </nav>

            <div className="border-t border-[#222222] pt-3">
              {userEmail ? (
                <div className="mb-2 truncate px-2 font-mono text-[11px] text-[#737373]">
                  {userEmail}
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="flex w-full items-center gap-2 rounded-[2px] px-3 py-2 text-xs font-medium text-[#a8a8a8] hover:bg-[#222222] hover:text-white"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                Sign out
              </button>
            </div>
          </aside>
        </div>
      ) : null}

      {/* Main Content Container */}
      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-6 lg:px-6 lg:py-8">
        {children}
      </main>

      {/* Join Meet Now Modal */}
      {joinOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="join-meet-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !joinBusy) {
              setJoinOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="w-full max-w-lg rounded-[2px] border border-[#333333] bg-[#161616] p-6">
            <div className="flex items-start justify-between gap-4 border-b border-[#222222] pb-4">
              <div>
                <h2
                  id="join-meet-modal-title"
                  className="text-lg font-medium tracking-[-0.02em] text-white"
                >
                  Join Google Meet Live Now
                </h2>
                <p className="mt-1 text-xs text-[#737373]">
                  Dispatch Pikapi into any Google Meet room and open the live cockpit.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Join Meet dialog"
                disabled={joinBusy}
                onClick={() => setJoinOpen(false)}
                className="rounded-[2px] p-1 text-[#737373] hover:bg-[#222222] hover:text-white disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              noValidate
              onSubmit={(e) => void handleJoinNowSubmit(e)}
              className="mt-5 space-y-4"
            >
              <div>
                <label
                  htmlFor="join-meet-url-input"
                  className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                >
                  Google Meet URL
                </label>
                <input
                  ref={joinUrlInputRef}
                  id="join-meet-url-input"
                  type="url"
                  required
                  value={joinUrl}
                  onChange={(e) => {
                    setJoinUrl(e.target.value);
                    if (joinError) setJoinError(null);
                  }}
                  placeholder="https://meet.google.com/zdx-gfqm-jyu"
                  className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="join-meet-title-input"
                    className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                  >
                    Meeting Title (Optional)
                  </label>
                  <input
                    id="join-meet-title-input"
                    type="text"
                    maxLength={200}
                    value={joinTitle}
                    onChange={(e) => setJoinTitle(e.target.value)}
                    placeholder="Ad-Hoc Sync"
                    className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="join-meet-mode-select"
                    className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                  >
                    Participation Mode
                  </label>
                  <select
                    id="join-meet-mode-select"
                    value={joinMode}
                    onChange={(e) => setJoinMode(e.target.value as AdHocJoinMode)}
                    className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                  >
                    <option value="AUTO_ANSWER">Auto-Answer (Tier-1 Grounded)</option>
                    <option value="ASK_TO_SPEAK">Ask Before Speaking</option>
                    <option value="OBSERVE_ONLY">Observe Only (Notetaker)</option>
                  </select>
                </div>
              </div>

              {joinError ? (
                <div
                  role="alert"
                  className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2.5 text-xs text-[#e5484d]"
                >
                  {joinError}
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 border-t border-[#222222] pt-4">
                <button
                  type="button"
                  disabled={joinBusy}
                  onClick={() => setJoinOpen(false)}
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#202020] px-4 text-xs font-medium text-white hover:bg-[#2a2a2a] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={joinBusy || !joinUrl.trim()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                >
                  <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  {joinBusy ? 'Dispatching…' : 'Join & Open Cockpit'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Delegate Re-Auth Portal Modal */}
      {reauthOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reauth-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !reauthBusy) {
              setReauthOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="w-full max-w-lg rounded-[2px] border border-[#333333] bg-[#161616] p-6">
            <div className="flex items-start justify-between gap-4 border-b border-[#222222] pb-4">
              <div>
                <h2
                  id="reauth-modal-title"
                  className="text-lg font-medium tracking-[-0.02em] text-white"
                >
                  Delegate Google Sign-In Portal (noVNC)
                </h2>
                <p className="mt-1 text-xs text-[#737373]">
                  Sign into <span className="font-mono text-[#a8a8a8]">{delegateEmail}</span> and
                  persist the encrypted Playwright profile.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Re-Auth dialog"
                disabled={reauthBusy}
                onClick={() => setReauthOpen(false)}
                className="rounded-[2px] p-1 text-[#737373] hover:bg-[#222222] hover:text-white disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {reauthError ? (
              <div
                role="alert"
                className="mt-4 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2.5 text-xs text-[#e5484d]"
              >
                {reauthError}
              </div>
            ) : null}

            {reauthLoading ? (
              <div className="mt-4 flex items-center gap-2.5 rounded-[2px] border border-[#222222] bg-[#000000] p-4 font-mono text-xs text-[#a8a8a8]">
                <Activity className="h-3.5 w-3.5 animate-spin text-[#4d6bff]" aria-hidden="true" />
                <span>Checking active noVNC portal session…</span>
              </div>
            ) : reauthStatus?.active ? (
              <div className="mt-4 space-y-3 rounded-[2px] border border-[#4d6bff]/40 bg-[#000000] p-4 text-xs">
                <div className="flex items-center gap-2 font-medium text-white">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-[1px] bg-[#4d6bff]" />
                  noVNC Re-Auth Session Active
                </div>
                {formattedReauthExpires ? (
                  <div className="font-mono text-[11px] text-[#a8a8a8]">
                    EXPIRES: {formattedReauthExpires}
                  </div>
                ) : null}
                {safeReauthUrl ? (
                  <a
                    href={safeReauthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3.5 text-xs font-medium text-white hover:bg-[#0c14e6]"
                  >
                    Open noVNC Browser
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                ) : null}
                <p className="font-mono text-[11px] leading-relaxed text-[#737373]">
                  Port 6080 is bound to 127.0.0.1:6080 on the host. Use an SSH tunnel or Tailscale when
                  connecting remotely.
                </p>
              </div>
            ) : (
              <div className="mt-4 rounded-[2px] border border-[#222222] bg-[#000000] p-4 font-mono text-xs leading-relaxed text-[#a8a8a8]">
                Spins up Xvfb + x11vnc + noVNC inside <span className="text-white">meet-bot</span>{' '}
                using <span className="text-white">NOVNC_PASSWORD</span>.
              </div>
            )}

            <div className="mt-5 flex items-center justify-end gap-2 border-t border-[#222222] pt-4">
              {reauthStatus?.active ? (
                <button
                  type="button"
                  disabled={reauthBusy || reauthLoading}
                  onClick={() => void handleStopReauth()}
                  className="h-9 rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-4 text-xs font-medium text-[#e5484d] hover:bg-[#222222] disabled:opacity-50"
                >
                  {reauthBusy ? 'Stopping…' : 'Stop Portal'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={reauthBusy || reauthLoading}
                  onClick={() => void handleStartReauth()}
                  className="h-9 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                >
                  {reauthBusy ? 'Starting…' : 'Start Re-Auth Session'}
                </button>
              )}
              <button
                type="button"
                disabled={reauthBusy}
                onClick={() => setReauthOpen(false)}
                className="h-9 rounded-[2px] border border-[#333333] bg-[#202020] px-4 text-xs font-medium text-white hover:bg-[#2a2a2a] disabled:opacity-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Dry-Run Test Meet Join Modal */}
      {dryRunOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="dryrun-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !dryRunBusy) {
              setDryRunOpen(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="w-full max-w-lg rounded-[2px] border border-[#333333] bg-[#161616] p-6">
            <div className="flex items-start justify-between gap-4 border-b border-[#222222] pb-4">
              <div>
                <h2
                  id="dryrun-modal-title"
                  className="text-lg font-medium tracking-[-0.02em] text-white"
                >
                  Test Meet Join (Dry-Run)
                </h2>
                <p className="mt-1 text-xs text-[#737373]">
                  Runs a verification bot join against a private Google Meet link and exits cleanly.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Dry-Run dialog"
                disabled={dryRunBusy}
                onClick={() => setDryRunOpen(false)}
                className="rounded-[2px] p-1 text-[#737373] hover:bg-[#222222] hover:text-white disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              noValidate
              onSubmit={(e) => void handleDryRunSubmit(e)}
              className="mt-5 space-y-4"
            >
              <div>
                <label
                  htmlFor="dryrun-url-input"
                  className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                >
                  Google Meet URL
                </label>
                <input
                  ref={dryRunUrlInputRef}
                  id="dryrun-url-input"
                  type="url"
                  required
                  value={dryRunUrl}
                  onChange={(e) => {
                    setDryRunUrl(e.target.value);
                    if (dryRunError) setDryRunError(null);
                  }}
                  placeholder="https://meet.google.com/abc-defg-hij"
                  className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white placeholder:text-[#525252] focus:border-[#4d6bff] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="dryrun-leave-ms-input"
                    className="mb-1.5 block text-xs font-medium text-[#a8a8a8]"
                  >
                    Leave After (ms)
                  </label>
                  <input
                    id="dryrun-leave-ms-input"
                    type="number"
                    min={5000}
                    max={120000}
                    step={1000}
                    value={dryRunLeaveMs}
                    onChange={(e) => setDryRunLeaveMs(Number(e.target.value) || 15000)}
                    className="h-10 w-full rounded-[2px] border border-[#333333] bg-[#0f0f0f] px-3 font-mono text-xs text-white focus:border-[#4d6bff] focus:outline-none"
                  />
                </div>
                <label className="flex h-10 cursor-pointer items-center gap-2.5 self-end rounded-[2px] border border-[#222222] bg-[#0f0f0f] px-3 text-xs text-[#a8a8a8] hover:border-[#333333]">
                  <input
                    type="checkbox"
                    checked={dryRunSendChat}
                    onChange={(e) => setDryRunSendChat(e.target.checked)}
                    className="h-4 w-4 rounded-[2px] border-[#333333] bg-[#161616] accent-[#0007cd]"
                  />
                  Send test chat message
                </label>
              </div>

              {dryRunError ? (
                <div
                  role="alert"
                  className="rounded-[2px] border border-[#e5484d]/30 bg-[#181818] px-3 py-2.5 text-xs text-[#e5484d]"
                >
                  {dryRunError}
                </div>
              ) : null}

              {dryRunResult ? (
                <div className="rounded-[2px] border border-[#222222] bg-[#000000] p-3.5 font-mono text-xs">
                  {dryRunReport?.ok ? (
                    <div className="space-y-1.5">
                      <div className="font-medium text-white">
                        <span className="text-[#4d6bff]">[PASS]</span> Dry-run completed · job=
                        {dryRunResult.jobId}
                      </div>
                      <div className="text-[#a8a8a8]">
                        state=
                        {dryRunReport.admitted
                          ? 'admitted'
                          : dryRunReport.lobbyWaiting
                            ? 'lobby_waiting'
                            : 'joined'}{' '}
                        · audio={Math.round(dryRunReport.audioInBytes / 1024)}KB · participants=
                        {dryRunReport.participantsCount} · duration=
                        {(dryRunReport.durationMs / 1000).toFixed(1)}s
                      </div>
                    </div>
                  ) : dryRunFailureText ? (
                    <div className="space-y-2.5">
                      <div className="font-medium text-[#e5484d]">
                        [FAIL] Dry-run failed · job={dryRunResult.jobId}
                      </div>
                      <div className="break-words text-[#a8a8a8]">{dryRunFailureText}</div>
                      {dryRunNeedsAuth ? (
                        <button
                          type="button"
                          onClick={() => {
                            setDryRunOpen(false);
                            setReauthError(null);
                            setReauthOpen(true);
                          }}
                          className="inline-flex h-8 items-center gap-1.5 rounded-[2px] bg-[#0007cd] px-3 font-sans text-xs font-medium text-white hover:bg-[#0c14e6]"
                        >
                          <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                          Open Re-Auth Portal
                        </button>
                      ) : null}
                    </div>
                  ) : dryRunCompletedWithoutReport ? (
                    <div className="space-y-1">
                      <div className="font-medium text-[#c99738]">
                        [WARN] Dry-run completed · job={dryRunResult.jobId}
                      </div>
                      <div className="text-[#a8a8a8]">
                        Worker finished without returning a structured report. Inspect meet-bot logs
                        or re-run.
                      </div>
                    </div>
                  ) : !dryRunError ? (
                    <div className="flex items-center gap-2 text-[#a8a8a8]">
                      <Activity
                        className="h-3.5 w-3.5 shrink-0 animate-spin text-[#4d6bff]"
                        aria-hidden="true"
                      />
                      <span>
                        job={dryRunResult.jobId} ·{' '}
                        {dryRunStatus?.state === 'active'
                          ? 'launching Chromium & joining Meet…'
                          : 'queued on meet-bot worker…'}{' '}
                        (ttl={dryRunResult.leaveAfterMs}ms)
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 border-t border-[#222222] pt-4">
                <button
                  type="button"
                  disabled={dryRunBusy}
                  onClick={() => setDryRunOpen(false)}
                  className="h-9 rounded-[2px] border border-[#333333] bg-[#202020] px-4 text-xs font-medium text-white hover:bg-[#2a2a2a] disabled:opacity-50"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={dryRunBusy || !dryRunUrl.trim()}
                  className="h-9 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white hover:bg-[#0c14e6] active:bg-[#0005a3] disabled:opacity-50"
                >
                  {dryRunBusy ? 'Enqueueing…' : 'Launch Dry-Run'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
