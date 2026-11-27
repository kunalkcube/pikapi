import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AppError from '@/app/error';
import NotFound from '@/app/not-found';
import { AppShell } from '@/components/AppShell';
import { LiveCockpitView } from '@/components/LiveCockpitView';
import { TodayView } from '@/components/TodayView';
import { VaultView } from '@/components/VaultView';
import { apiClient, ApiClientError } from '@/lib/api-client';
import type { ContextDocumentItem, MeetingItem, PersonaProfile } from '@/lib/types';

const routerPushMock = vi.fn();
const routerReplaceMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPushMock, replace: routerReplaceMock }),
  usePathname: () => '/live/11111111-1111-4111-8111-111111111111',
  useSearchParams: () => new URLSearchParams(),
}));

const sampleMeeting: MeetingItem = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: '00000000-0000-4000-8000-000000000001',
  calendarEventId: 'cal-evt-1',
  meetUrl: 'https://meet.google.com/abc-defg-hij',
  title: 'Daily 11:00 AM Engineering Sync',
  description: 'Standup',
  attendees: [{ email: 'kunal@company.com', name: 'Kunal' }],
  scheduledStart: '2026-11-26T11:00:00.000Z',
  scheduledEnd: '2026-11-26T11:30:00.000Z',
  state: 'SCHEDULED',
  version: 1,
  autoJoin: true,
  skipToday: false,
  morningNote: null,
  compiledBriefJson: null,
  lastError: null,
  joinedAt: null,
  endedAt: null,
  createdAt: '2026-11-26T08:00:00.000Z',
  updatedAt: '2026-11-26T08:00:00.000Z',
};

const samplePersona: PersonaProfile = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '00000000-0000-4000-8000-000000000001',
  roleSummary: 'Staff Backend Engineer',
  currentFocus: 'Hardening Pikapi cockpit',
  styleGuide: 'Crisp, 1-3 sentences.',
  styleExamples: [],
  neverDiscloseRules: ['compensation'],
  voiceId: null,
  gmailAllowlist: ['label:engineering'],
  driveAllowlist: [],
  ownerPresencePolicy: 'shadow_notetaker',
  dailyAutoJoinDefault: true,
  createdAt: '2026-11-25T08:00:00.000Z',
  updatedAt: '2026-11-26T08:00:00.000Z',
};

class MockEventSource {
  public onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
  public closed = false;

  addEventListener(type: string, cb: EventListenerOrEventListenerObject): void {
    const fn: (ev: MessageEvent<string>) => void =
      typeof cb === 'function' ? (ev) => cb(ev) : (ev) => cb.handleEvent(ev);
    const existing = this.listeners.get(type) ?? [];
    existing.push(fn);
    this.listeners.set(type, existing);
  }

  emit(type: string, payload: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe('Web Cockpit Production Hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    routerPushMock.mockReset();
    routerReplaceMock.mockReset();
  });

  it('renders dark-theme 404 NotFound boundary with Back to Today’s Cockpit link', () => {
    render(<NotFound />);
    expect(screen.getByText(/Page not found in Pikapi Cockpit/i)).toBeInTheDocument();
    const backLink = screen.getByRole('link', { name: /Back to Today's Cockpit/i });
    expect(backLink).toHaveAttribute('href', '/');
  });

  it('renders AppError boundary with Try Again reset trigger and error digest', () => {
    const reset = vi.fn();
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = Object.assign(new Error('Boom in live panel'), { digest: 'ERR-42' });

    render(<AppError error={err} reset={reset} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Boom in live panel')).toBeInTheDocument();
    expect(screen.getByText(/Error ID: ERR-42/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Try Again/i }));
    expect(reset).toHaveBeenCalledTimes(1);
    consoleSpy.mockRestore();
  });

  it('LiveCockpitView: guards Leave Call with 2-step confirmation and preserves Whisper & Tier-2 state on command failure', async () => {
    const mockEs = new MockEventSource();
    vi.spyOn(apiClient, 'createMeetingEventSource').mockReturnValue(
      mockEs as unknown as EventSource,
    );
    vi.spyOn(apiClient, 'getMeeting').mockResolvedValue({ meeting: sampleMeeting });
    const sendCmdSpy = vi
      .spyOn(apiClient, 'sendBotCommand')
      .mockRejectedValueOnce(new ApiClientError(503, 'bot_offline', 'Bot worker unreachable'))
      .mockRejectedValueOnce(new ApiClientError(503, 'bot_offline', 'Bot worker unreachable'))
      .mockResolvedValue({
        ok: true,
        command: {
          type: 'leave',
          meetingId: sampleMeeting.id,
          issuedAt: new Date().toISOString(),
          issuedBy: 'kunal@company.com',
        },
      });

    render(<LiveCockpitView meetingId={sampleMeeting.id} />);

    mockEs.emit('snapshot', {
      meeting: {
        id: sampleMeeting.id,
        title: sampleMeeting.title,
        state: 'ACTIVE_LISTENING',
        version: 2,
        meetUrl: sampleMeeting.meetUrl,
        scheduledStart: sampleMeeting.scheduledStart,
        scheduledEnd: sampleMeeting.scheduledEnd,
        joinedAt: null,
        endedAt: null,
      },
      segments: [],
      turns: [],
      timestamp: new Date().toISOString(),
    });

    // Emit duplicate Tier-2 event + second distinct Tier-2 event
    mockEs.emit('tier2_approval_requested', {
      type: 'tier2_approval_requested',
      meetingId: sampleMeeting.id,
      turnId: '55555555-5555-4555-8555-555555555555',
      question: 'Ship on Friday?',
      suggestedReply: 'Yes, Friday works.',
      timestamp: new Date().toISOString(),
    });
    mockEs.emit('tier2_approval_requested', {
      type: 'tier2_approval_requested',
      meetingId: sampleMeeting.id,
      turnId: '55555555-5555-4555-8555-555555555555',
      question: 'Ship on Friday?',
      suggestedReply: 'OVERWRITTEN REPLY SHOULD BE IGNORED',
      timestamp: new Date().toISOString(),
    });

    await waitFor(() => {
      expect(screen.getAllByLabelText('Tier 2 Commitment Approval')).toHaveLength(1);
    });

    // Attempt Approve when command fails -> Tier-2 card MUST remain visible
    fireEvent.click(screen.getByRole('button', { name: /Approve & Speak Reply/i }));
    await waitFor(() => {
      expect(screen.getByText('Bot worker unreachable')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('Tier 2 Commitment Approval')).toBeInTheDocument();

    // Attempt Whisper when command fails -> draft text MUST be preserved
    const whisperBox = screen.getByLabelText('Whisper instruction');
    fireEvent.change(whisperBox, { target: { value: 'Keep this message on failure' } });
    fireEvent.click(screen.getByRole('button', { name: /Send Whisper/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledTimes(2);
    });
    expect(whisperBox).toHaveValue('Keep this message on failure');

    // Leave Call requires confirmation; Cancel aborts without calling API
    fireEvent.click(screen.getByRole('button', { name: /^Leave Call$/i }));
    expect(sendCmdSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^Leave Call$/i })).toBeInTheDocument();
    expect(sendCmdSpy).toHaveBeenCalledTimes(2);

    // Second click on Leave Call + Confirm Leave sends command
    fireEvent.click(screen.getByRole('button', { name: /^Leave Call$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Leave/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledWith(sampleMeeting.id, {
        type: 'leave',
        reason: 'Owner clicked Leave Call in Live Cockpit',
      });
    });
  });

  it('LiveCockpitView: shows stale heartbeat warning (>20s) and smart auto-scroll Jump to latest button', async () => {
    const mockEs = new MockEventSource();
    vi.spyOn(apiClient, 'createMeetingEventSource').mockReturnValue(
      mockEs as unknown as EventSource,
    );
    vi.spyOn(apiClient, 'getMeeting').mockResolvedValue({ meeting: sampleMeeting });

    render(<LiveCockpitView meetingId={sampleMeeting.id} />);

    // Emit heartbeat from 35 seconds ago while call is ACTIVE_LISTENING
    mockEs.emit('bot_heartbeat', {
      type: 'bot_heartbeat',
      meetingId: sampleMeeting.id,
      workerId: 'worker-1',
      state: 'ACTIVE_LISTENING',
      ownerPresent: false,
      muted: false,
      timestamp: new Date(Date.now() - 35_000).toISOString(),
    });

    await waitFor(() => {
      expect(screen.getByText(/Heartbeat stale/i)).toBeInTheDocument();
    });

    // Simulate user scrolling up in transcript container
    const scrollContainer = screen.getByTestId('live-transcript-scroll');
    Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollTop', { value: 100, configurable: true });
    fireEvent.scroll(scrollContainer);

    mockEs.emit('transcript_segment', {
      type: 'transcript_segment',
      meetingId: sampleMeeting.id,
      segment: {
        id: '44444444-4444-4444-8444-444444444444',
        meetingId: sampleMeeting.id,
        speakerName: 'Priya',
        speakerEmail: null,
        text: 'New utterance while scrolled up',
        source: 'audio',
        startedAtMs: 2000,
        endedAtMs: 4000,
        isFinal: true,
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Jump to latest \(1 new\)/i })).toBeInTheDocument();
    });
  });

  it('AppShell: validates Google Meet URLs inline, closes modals on Escape, and surfaces Open Re-Auth Portal on accounts.google.com dry-run error', async () => {
    vi.spyOn(apiClient, 'getSession').mockResolvedValue({
      authenticated: true,
      user: { email: 'kunal@company.com' },
      csrfToken: 'csrf-123',
    });
    vi.spyOn(apiClient, 'getGoogleOAuthStatus').mockResolvedValue({
      connected: true,
      provider: 'google',
      scopes: ['calendar'],
      expiresAt: null,
      needsAuth: false,
      delegateEmail: 'kunal.ai@company.com',
    });
    vi.spyOn(apiClient, 'getDelegateHealth').mockResolvedValue({
      delegate: { status: 'valid', delegateEmail: 'kunal.ai@company.com', lastCheckedAt: null },
      activeBot: null,
      connectivity: null,
      checkedAt: new Date().toISOString(),
    });
    const joinNowSpy = vi.spyOn(apiClient, 'joinMeetNow');
    vi.spyOn(apiClient, 'triggerDryRun').mockResolvedValue({
      queued: true,
      jobId: 'dry-run-auth-1',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      leaveAfterMs: 15000,
      sendTestChat: false,
    });
    vi.spyOn(apiClient, 'getDryRunStatus').mockResolvedValue({
      jobId: 'dry-run-auth-1',
      state: 'failed',
      report: null,
      failedReason: 'Redirected to https://accounts.google.com/ServiceLogin',
    });

    render(
      <AppShell>
        <div>Body</div>
      </AppShell>,
    );

    await waitFor(() => {
      expect(screen.getByText('Body')).toBeInTheDocument();
    });

    // Open Join Meet modal and submit non-Meet URL -> inline validation blocks request
    fireEvent.click(screen.getByRole('button', { name: /^Join Meet$/i }));
    fireEvent.change(screen.getByLabelText(/Google Meet URL/i), {
      target: { value: 'https://zoom.us/j/999999' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Join & Open Cockpit/i }));

    expect(screen.getByRole('alert')).toHaveTextContent(/meet\.google\.com/i);
    expect(joinNowSpy).not.toHaveBeenCalled();

    // Escape closes modal
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Open System Status popover -> click Test Meet Join -> accounts.google.com error shows Open Re-Auth Portal
    fireEvent.click(screen.getByRole('button', { name: /System status and controls/i }));
    fireEvent.click(screen.getByRole('button', { name: /Test Meet Join/i }));
    fireEvent.change(screen.getByLabelText(/Google Meet URL/i), {
      target: { value: 'https://meet.google.com/abc-defg-hij' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Launch Dry-Run/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Open Re-Auth Portal/i })).toBeInTheDocument();
    });
  });

  it('TodayView: renders daily note failure as alert (not green success) and guards rapid Join Now clicks', async () => {
    vi.spyOn(apiClient, 'listMeetings').mockResolvedValue({ meetings: [sampleMeeting] });
    vi.spyOn(apiClient, 'getPersona').mockResolvedValue({ persona: samplePersona });
    vi.spyOn(apiClient, 'getDelegateHealth').mockResolvedValue({
      delegate: { status: 'valid', delegateEmail: 'kunal.ai@company.com', lastCheckedAt: null },
      activeBot: null,
      connectivity: null,
      checkedAt: new Date().toISOString(),
    });
    vi.spyOn(apiClient, 'updateDailyNote').mockRejectedValueOnce(
      new ApiClientError(500, 'internal', 'Database unavailable'),
    );

    let resolveJoin!: (val: { ok: boolean; meetingId: string; jobId: string }) => void;
    const joinSpy = vi.spyOn(apiClient, 'joinMeeting').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveJoin = resolve;
        }),
    );

    render(<TodayView />);

    await waitFor(() => {
      expect(screen.getAllByText(sampleMeeting.title).length).toBeGreaterThanOrEqual(1);
    });

    // Failing daily note renders role="alert"
    fireEvent.click(screen.getByRole('button', { name: 'Save Daily Status' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Database unavailable');
    });

    // Rapid clicks on Join Now only fire once
    const joinBtns = screen.getAllByRole('button', { name: /Join Now/i });
    fireEvent.click(joinBtns[0]!);
    fireEvent.click(joinBtns[0]!);
    expect(joinSpy).toHaveBeenCalledTimes(1);

    resolveJoin({ ok: true, meetingId: sampleMeeting.id, jobId: 'job-1' });
    await waitFor(() => {
      expect(routerPushMock).toHaveBeenCalledWith(`/live/${sampleMeeting.id}`);
    });
  });

  it('VaultView: warns on unsaved Never-Disclose pill changes and requires 2-step delete confirmation for documents', async () => {
    const doc: ContextDocumentItem = {
      id: 'doc-1',
      userId: samplePersona.userId,
      sourceType: 'vault',
      sourceId: 'manual-1',
      title: 'Architecture Spec',
      sensitivity: 'internal_only',
      syncedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    vi.spyOn(apiClient, 'getPersona').mockResolvedValue({ persona: samplePersona });
    vi.spyOn(apiClient, 'getNeverDisclose').mockResolvedValue({
      rules: samplePersona.neverDiscloseRules,
    });
    vi.spyOn(apiClient, 'getWorkspaceAllowlists').mockResolvedValue({
      gmailAllowlist: samplePersona.gmailAllowlist,
      driveAllowlist: samplePersona.driveAllowlist,
    });
    vi.spyOn(apiClient, 'listContextDocuments').mockResolvedValue({ documents: [doc] });
    vi.spyOn(apiClient, 'getGoogleOAuthStatus').mockResolvedValue({
      connected: true,
      provider: 'google',
      scopes: ['calendar'],
      expiresAt: null,
      needsAuth: false,
      delegateEmail: 'kunal.ai@company.com',
    });
    const deleteSpy = vi
      .spyOn(apiClient, 'deleteContextDocument')
      .mockResolvedValue({ deleted: true, id: doc.id });

    render(<VaultView />);

    await waitFor(() => {
      expect(screen.getByText('Architecture Spec')).toBeInTheDocument();
    });

    // Adding a Never-Disclose rule shows Unsaved changes warning
    fireEvent.change(screen.getByLabelText('New never-disclose rule'), {
      target: { value: 'acquisition' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add Rule' }));
    expect(screen.getByText(/Changes are staged locally/i)).toBeInTheDocument();

    // Deleting a document requires confirmation click
    fireEvent.click(screen.getByRole('button', { name: 'Delete Architecture Spec' }));
    expect(deleteSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith('doc-1');
    });
  });
});
