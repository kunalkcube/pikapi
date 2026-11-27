import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LiveIndexPage from '@/app/live/page';
import { AppShell } from '@/components/AppShell';
import { LiveCockpitView } from '@/components/LiveCockpitView';
import { MeetingDetailView } from '@/components/MeetingDetailView';
import { TodayView } from '@/components/TodayView';
import { VaultView } from '@/components/VaultView';
import { apiClient } from '@/lib/api-client';
import type { MeetingDetailsResponse, MeetingItem, PersonaProfile } from '@/lib/types';

const routerPushMock = vi.fn();
const routerReplaceMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPushMock, replace: routerReplaceMock }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const sampleMeeting: MeetingItem = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: '00000000-0000-4000-8000-000000000001',
  calendarEventId: 'cal-evt-1',
  meetUrl: 'https://meet.google.com/abc-defg-hij',
  title: 'Daily 11:00 AM Engineering Sync',
  description: 'Standup',
  attendees: [
    { email: 'kunal@company.com', name: 'Kunal' },
    { email: 'priya@company.com', name: 'Priya' },
  ],
  scheduledStart: '2026-11-26T11:00:00.000Z',
  scheduledEnd: '2026-11-26T11:30:00.000Z',
  state: 'ACTIVE_LISTENING',
  version: 2,
  autoJoin: true,
  skipToday: false,
  morningNote: 'Mention OAuth integration tests finish today',
  compiledBriefJson: {
    compiledAt: new Date('2026-11-26T10:45:00.000Z'),
    summary: 'OAuth migration is complete; integration tests are running today.',
    recentDecisions: ['Ship v2 OAuth callback before Friday'],
    openActionItems: ['Run full kcube staging smoke test'],
    keyFacts: ['verloc cf/clef threshold at 0.80'],
    citedChunkIds: ['22222222-2222-4222-8222-222222222222'],
  },
  lastError: null,
  joinedAt: null,
  endedAt: null,
  createdAt: '2026-11-26T08:00:00.000Z',
  updatedAt: '2026-11-26T10:45:00.000Z',
};

const samplePersona: PersonaProfile = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '00000000-0000-4000-8000-000000000001',
  roleSummary: 'Staff Backend Engineer',
  currentFocus: 'OAuth migration & kcube staging',
  styleGuide: 'Crisp, 1-3 sentences, no fluff.',
  styleExamples: [{ context: 'Asked about blocker', reply: 'No blockers right now.' }],
  neverDiscloseRules: ['compensation', 'HR'],
  voiceId: null,
  gmailAllowlist: ['label:engineering'],
  driveAllowlist: ['folder:abc123'],
  ownerPresencePolicy: 'shadow_notetaker',
  dailyAutoJoinDefault: true,
  createdAt: '2026-11-25T08:00:00.000Z',
  updatedAt: '2026-11-26T08:00:00.000Z',
};

class MockEventSource {
  public static instances: MockEventSource[] = [];
  public onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
  public closed = false;

  constructor(public readonly url: string) {
    MockEventSource.instances.push(this);
  }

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

describe('Pikapi Cockpit Core Flows', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    routerPushMock.mockReset();
    routerReplaceMock.mockReset();
    MockEventSource.instances = [];
  });

  it('Flow 1 & 2: TodayView renders 11 AM card, brief, saves daily note, toggles, and supports Join Now & Retry', async () => {
    const failedMeeting: MeetingItem = {
      ...sampleMeeting,
      id: '11111111-1111-4111-8111-111111111112',
      calendarEventId: 'cal-evt-2',
      title: 'Afternoon Design Review',
      state: 'FAILED',
      lastError: 'Chromium crashed',
    };

    vi.spyOn(apiClient, 'listMeetings').mockResolvedValue({
      meetings: [sampleMeeting, failedMeeting],
    });
    vi.spyOn(apiClient, 'getPersona').mockResolvedValue({ persona: samplePersona });
    vi.spyOn(apiClient, 'getDelegateHealth').mockResolvedValue({
      delegate: { status: 'valid', delegateEmail: 'kunal.ai@company.com', lastCheckedAt: null },
      activeBot: null,
      connectivity: null,
      checkedAt: new Date().toISOString(),
    });
    const updateDailySpy = vi.spyOn(apiClient, 'updateDailyNote').mockResolvedValue({
      persona: { ...samplePersona, currentFocus: 'Testing kcube Docker stack' },
      document: {
        id: 'd1',
        userId: samplePersona.userId,
        sourceType: 'daily_note',
        sourceId: 'daily-note-2026-11-26',
        title: 'Daily Focus',
        sensitivity: 'internal_only',
        syncedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      chunksCount: 1,
      embeddedCount: 1,
      reusedCount: 0,
    });
    const updateSettingsSpy = vi
      .spyOn(apiClient, 'updateMeetingSettings')
      .mockResolvedValue({ meeting: { ...sampleMeeting, skipToday: true } });
    const retrySpy = vi.spyOn(apiClient, 'retryMeeting').mockResolvedValue({
      ok: true,
      meetingId: failedMeeting.id,
      status: 'SCHEDULED',
      briefCompiled: true,
    });
    const joinSpy = vi.spyOn(apiClient, 'joinMeeting').mockResolvedValue({
      ok: true,
      meetingId: failedMeeting.id,
      jobId: 'join-123',
      status: 'SCHEDULED',
    });

    render(<TodayView />);

    await waitFor(() => {
      expect(
        screen.getAllByText('Daily 11:00 AM Engineering Sync').length,
      ).toBeGreaterThanOrEqual(1);
    });
    expect(
      screen.getByText('OAuth migration is complete; integration tests are running today.'),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Open Live Cockpit').length).toBeGreaterThanOrEqual(1);

    const focusInput = screen.getByLabelText(/What I’m working on today/i);
    fireEvent.change(focusInput, { target: { value: 'Testing kcube Docker stack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Daily Status' }));

    await waitFor(() => {
      expect(updateDailySpy).toHaveBeenCalledWith({ note: 'Testing kcube Docker stack' });
    });

    const skipButtons = screen.getAllByRole('switch', { name: /Skip Today/i });
    fireEvent.click(skipButtons[0]!);
    await waitFor(() => {
      expect(updateSettingsSpy).toHaveBeenCalledWith(sampleMeeting.id, { skipToday: true });
    });

    // Retry failed meeting
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(retrySpy).toHaveBeenCalledWith(failedMeeting.id);
    });

    // Manual Join Now on meeting with meetUrl navigates to /live/:id
    fireEvent.click(screen.getByRole('button', { name: 'Join Now' }));
    await waitFor(() => {
      expect(joinSpy).toHaveBeenCalledWith(failedMeeting.id);
      expect(routerPushMock).toHaveBeenCalledWith(`/live/${failedMeeting.id}`);
    });
  });

  it('Flow 1b: TodayView renders completed READY meetings as Attended with View Recap only (no pre-call controls)', async () => {
    const completedMeeting: MeetingItem = {
      ...sampleMeeting,
      id: '11111111-1111-4111-8111-111111111199',
      calendarEventId: 'cal-evt-ready',
      title: 'Completed Morning Standup',
      state: 'READY',
    };

    vi.spyOn(apiClient, 'listMeetings').mockResolvedValue({
      meetings: [completedMeeting],
    });
    vi.spyOn(apiClient, 'getPersona').mockResolvedValue({ persona: samplePersona });
    vi.spyOn(apiClient, 'getDelegateHealth').mockResolvedValue({
      delegate: { status: 'valid', delegateEmail: 'kunal.ai@company.com', lastCheckedAt: null },
      activeBot: null,
      connectivity: null,
      checkedAt: new Date().toISOString(),
    });

    render(<TodayView />);

    await waitFor(() => {
      expect(screen.getAllByText('Completed Morning Standup').length).toBeGreaterThanOrEqual(1);
    });

    // Status label is Attended (never Ready)
    expect(screen.getAllByText('Attended').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();

    // Only post-call View Recap links are rendered
    const recapLinks = screen.getAllByRole('link', { name: /View Recap/i });
    expect(recapLinks.length).toBeGreaterThanOrEqual(1);
    expect(recapLinks[0]).toHaveAttribute('href', `/meetings/${completedMeeting.id}`);

    // No pre-call / live controls on already-attended calls
    expect(screen.queryByRole('switch', { name: /Auto-Join/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /Skip Today/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Morning Note/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Join Now/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Live$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open Live Cockpit/i })).not.toBeInTheDocument();
  });

  it('Flow 2b: AppShell System Status popover opens Re-Auth Portal and top bar Join Meet dispatches ad-hoc join', async () => {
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
      connectivity: {
        redis: { configured: true, ok: true, latencyMs: 2 },
        verloc: { configured: true, ok: true, latencyMs: 14 },
        deepgram: { configured: true, ok: true },
        fishAudio: { configured: true, ok: true },
      },
      checkedAt: new Date().toISOString(),
    });
    const reauthStatusSpy = vi.spyOn(apiClient, 'getReauthStatus').mockResolvedValue({
      active: true,
      url: 'http://localhost:6080/vnc.html?autoconnect=1&resize=scale',
      startedAt: '2026-11-26T10:00:00.000Z',
      expiresAt: '2026-11-26T10:15:00.000Z',
    });
    const joinNowSpy = vi.spyOn(apiClient, 'joinMeetNow').mockResolvedValue({
      ok: true,
      meetingId: '99999999-9999-4999-8999-999999999999',
      jobId: 'join-adhoc-1',
      meetUrl: 'https://meet.google.com/zdx-gfqm-jyu',
      status: 'SCHEDULED',
    });

    render(
      <AppShell activeMeetingId={sampleMeeting.id}>
        <div>Child Content</div>
      </AppShell>,
    );

    await waitFor(() => {
      expect(screen.getByText('Child Content')).toBeInTheDocument();
      expect(screen.getByText('4/4 Healthy')).toBeInTheDocument();
    });

    // Open System Status popover -> verify OAuth + probes + launch Re-Auth Portal
    fireEvent.click(screen.getByRole('button', { name: /System status and controls/i }));
    expect(screen.getByText('Google Workspace Connected')).toBeInTheDocument();
    expect(screen.getByText('verloc')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Re-Auth Portal/i }));
    await waitFor(() => {
      expect(reauthStatusSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText('noVNC Re-Auth Session Active')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Stop Portal' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Opening Join Meet modal dispatches ad-hoc join and navigates to /live/:id
    fireEvent.click(screen.getByRole('button', { name: /^Join Meet$/i }));
    const urlInput = screen.getByLabelText(/Google Meet URL/i);
    fireEvent.change(urlInput, { target: { value: 'https://meet.google.com/zdx-gfqm-jyu' } });
    fireEvent.click(screen.getByRole('button', { name: /Join & Open Cockpit/i }));

    await waitFor(() => {
      expect(joinNowSpy).toHaveBeenCalledWith({
        meetUrl: 'https://meet.google.com/zdx-gfqm-jyu',
        mode: 'AUTO_ANSWER',
      });
      expect(routerPushMock).toHaveBeenCalledWith(
        '/live/99999999-9999-4999-8999-999999999999',
      );
    });
  });

  it('Flow 2c: AppShell renders actionable inline alert strips for disconnected OAuth and expired Delegate, and /live supports inline quick-join', async () => {
    vi.spyOn(apiClient, 'getSession').mockResolvedValue({
      authenticated: true,
      user: { email: 'kunal@company.com' },
      csrfToken: 'csrf-123',
    });
    vi.spyOn(apiClient, 'getGoogleOAuthStatus').mockResolvedValue({
      connected: false,
      provider: 'google',
      scopes: [],
      expiresAt: null,
      needsAuth: true,
      delegateEmail: 'kunal.ai@company.com',
    });
    vi.spyOn(apiClient, 'getDelegateHealth').mockResolvedValue({
      delegate: { status: 'expired', delegateEmail: 'kunal.ai@company.com', lastCheckedAt: null },
      activeBot: null,
      connectivity: null,
      checkedAt: new Date().toISOString(),
    });
    vi.spyOn(apiClient, 'listMeetings').mockResolvedValue({ meetings: [] });
    const joinNowSpy = vi.spyOn(apiClient, 'joinMeetNow').mockResolvedValue({
      ok: true,
      meetingId: '88888888-8888-4888-8888-888888888888',
      jobId: 'join-quick-1',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      status: 'SCHEDULED',
    });

    render(<LiveIndexPage />);

    await waitFor(() => {
      expect(
        screen.getByText(/Google Workspace OAuth requires authentication/i),
      ).toBeInTheDocument();
      expect(screen.getByText(/Delegate browser session expired/i)).toBeInTheDocument();
      expect(screen.getByText('Instant Meet Dispatch')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/Google Meet URL/i), {
      target: { value: 'https://meet.google.com/abc-defg-hij' },
    });
    fireEvent.change(screen.getByLabelText(/Title \(Optional\)/i), {
      target: { value: 'Quick Architecture Sync' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Launch$/i }));

    await waitFor(() => {
      expect(joinNowSpy).toHaveBeenCalledWith({
        meetUrl: 'https://meet.google.com/abc-defg-hij',
        title: 'Quick Architecture Sync',
        mode: 'AUTO_ANSWER',
      });
      expect(routerPushMock).toHaveBeenCalledWith(
        '/live/88888888-8888-4888-8888-888888888888',
      );
    });
  });

  it('Flow 3: LiveCockpitView starts neutral before snapshot, streams SSE events, approves Tier-2 prompt, whispers, and fires kill-switches', async () => {
    const mockEs = new MockEventSource('/api/meetings/m1/stream');
    vi.spyOn(apiClient, 'createMeetingEventSource').mockReturnValue(
      mockEs as unknown as EventSource,
    );
    vi.spyOn(apiClient, 'getMeeting').mockResolvedValue({ meeting: sampleMeeting });
    const sendCmdSpy = vi.spyOn(apiClient, 'sendBotCommand').mockResolvedValue({
      ok: true,
      command: {
        type: 'mute',
        meetingId: sampleMeeting.id,
        issuedAt: new Date().toISOString(),
        issuedBy: 'kunal@company.com',
      },
    });

    render(<LiveCockpitView meetingId={sampleMeeting.id} />);

    // Before snapshot arrives, does not falsely flash Active Listening
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    expect(screen.queryByText('Live · Listening')).not.toBeInTheDocument();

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

    mockEs.emit('transcript_segment', {
      type: 'transcript_segment',
      meetingId: sampleMeeting.id,
      segment: {
        id: '44444444-4444-4444-8444-444444444444',
        meetingId: sampleMeeting.id,
        speakerName: 'Priya',
        speakerEmail: 'priya@company.com',
        text: 'Kunal, can you commit to shipping billing v2 on Friday?',
        source: 'audio',
        startedAtMs: 12000,
        endedAtMs: 16000,
        isFinal: true,
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });

    mockEs.emit('agent_turn', {
      type: 'agent_turn',
      meetingId: sampleMeeting.id,
      turn: {
        id: '55555555-5555-4555-8555-555555555555',
        meetingId: sampleMeeting.id,
        triggerSegmentId: '44444444-4444-4444-8444-444444444444',
        clefDecisionJson: {
          addressed: 'yes',
          confidence: 0.94,
          tier: 'tier2_commitment_or_approval',
          channel: 'voice',
        },
        tier: 'tier2_commitment_or_approval',
        channel: 'voice',
        spokenText: "I've flagged the Friday date for Kunal to confirm right after the call.",
        citedChunkIds: ['22222222-2222-4222-8222-222222222222'],
        status: 'deferred',
        userCorrection: null,
        correctedAt: null,
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });

    mockEs.emit('tier2_approval_requested', {
      type: 'tier2_approval_requested',
      meetingId: sampleMeeting.id,
      turnId: '55555555-5555-4555-8555-555555555555',
      question: 'Can you commit to shipping billing v2 on Friday?',
      suggestedReply: 'Yes, Kunal confirmed Friday works once integration tests pass.',
      timestamp: new Date().toISOString(),
    });

    await waitFor(() => {
      expect(screen.getByText('Live · Listening')).toBeInTheDocument();
      expect(screen.getByText('Priya')).toBeInTheDocument();
      expect(screen.getByText(/Tier-2 Commitment Approval Requested/i)).toBeInTheDocument();
      expect(screen.getByText(/cf\/clef 94%/i)).toBeInTheDocument();
      expect(screen.getAllByText('22222222').length).toBeGreaterThanOrEqual(1);
    });

    // Approve Tier-2 prompt
    fireEvent.click(screen.getByRole('button', { name: /Approve & Speak Reply/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledWith(sampleMeeting.id, {
        type: 'approve_tier2',
        turnId: '55555555-5555-4555-8555-555555555555',
        replyText: 'Yes, Kunal confirmed Friday works once integration tests pass.',
      });
    });

    // Send Whisper
    const whisperBox = screen.getByPlaceholderText(/Tell them the API deploy/i);
    fireEvent.change(whisperBox, { target: { value: 'Say deploy is at 4pm' } });
    fireEvent.click(screen.getByRole('button', { name: /Send Whisper/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledWith(sampleMeeting.id, {
        type: 'whisper',
        text: 'Say deploy is at 4pm',
        channel: 'voice',
      });
    });

    // Mute & Leave kill-switches (Leave requires 2-step confirmation)
    fireEvent.click(screen.getByRole('button', { name: /Mute Agent/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledWith(sampleMeeting.id, { type: 'mute' });
    });

    fireEvent.click(screen.getByRole('button', { name: /^Leave Call$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Leave/i }));
    await waitFor(() => {
      expect(sendCmdSpy).toHaveBeenCalledWith(sampleMeeting.id, {
        type: 'leave',
        reason: 'Owner clicked Leave Call in Live Cockpit',
      });
    });
  });

  it('Flow 4 & 5: MeetingDetailView updates action items, corrects agent reply, and runs meeting Q&A', async () => {
    const details: MeetingDetailsResponse = {
      meeting: { ...sampleMeeting, state: 'READY' },
      summary: {
        id: '66666666-6666-4666-8666-666666666666',
        meetingId: sampleMeeting.id,
        tldr: 'Team aligned on OAuth rollout and kcube deployment.',
        topicsJson: [{ title: 'OAuth Cutover', timestampMs: 12000, summary: 'Tests passing' }],
        decisionsJson: [{ summary: 'Deploy Thursday evening', owner: 'Kunal', timestampMs: 25000 }],
        deferredQuestionsJson: [
          { question: 'Confirm Friday billing deadline', askedBy: 'Priya', timestampMs: 42000 },
        ],
        emailedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      actionItems: {
        kunal: [
          {
            id: '77777777-7777-4777-8777-777777777777',
            meetingId: sampleMeeting.id,
            ownerBucket: 'kunal',
            ownerName: 'Kunal',
            title: 'Verify kcube Docker memory caps',
            dueHint: 'Tomorrow',
            status: 'open',
            sourceQuote: 'Kunal will verify kcube memory caps',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        team: [],
        all: [],
      },
      agentTurns: [
        {
          id: '88888888-8888-4888-8888-888888888888',
          meetingId: sampleMeeting.id,
          triggerSegmentId: null,
          clefDecisionJson: {
            addressed: 'yes',
            confidence: 0.91,
            tier: 'tier1_grounded_fact',
            channel: 'voice',
          },
          tier: 'tier1_grounded_fact',
          channel: 'voice',
          spokenText: 'Kunal is using Redis 6.',
          citedChunkIds: [],
          status: 'spoken',
          userCorrection: null,
          correctedAt: null,
          createdAt: new Date(),
        },
      ],
      transcriptSegments: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          meetingId: sampleMeeting.id,
          speakerName: 'Priya',
          speakerEmail: 'priya@company.com',
          text: 'Which Redis version are we running on kcube?',
          source: 'audio',
          startedAtMs: 12000,
          endedAtMs: 15000,
          isFinal: true,
          createdAt: new Date(),
        },
      ],
      deferredQuestions: [
        { question: 'Confirm Friday billing deadline', askedBy: 'Priya', timestampMs: 42000 },
      ],
    };

    vi.spyOn(apiClient, 'getMeetingDetails').mockResolvedValue(details);
    const patchActionSpy = vi.spyOn(apiClient, 'updateActionItemStatus').mockResolvedValue({
      actionItem: { ...details.actionItems.kunal[0]!, status: 'done' },
    });
    const correctTurnSpy = vi.spyOn(apiClient, 'correctAgentTurn').mockResolvedValue({
      turn: {
        ...details.agentTurns[0]!,
        userCorrection: 'We run Redis 7 Alpine with 64m limit.',
        correctedAt: new Date(),
      },
      document: {
        id: 'doc-corr-1',
        userId: samplePersona.userId,
        sourceType: 'vault',
        sourceId: 'correction:88888888',
        title: 'Reply Correction',
        sensitivity: 'internal_only',
        syncedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      chunksCount: 1,
    });
    const askSpy = vi.spyOn(apiClient, 'askAboutMeeting').mockResolvedValue({
      meetingId: sampleMeeting.id,
      question: 'What Redis version?',
      answer: 'Priya asked about the Redis version on kcube.',
      citations: [
        {
          meetingId: sampleMeeting.id,
          speakerName: 'Priya',
          timestampMs: 12000,
          quote: 'Which Redis version are we running on kcube?',
        },
      ],
    });

    render(<MeetingDetailView meetingId={sampleMeeting.id} />);

    await waitFor(() => {
      expect(screen.getByText('Team aligned on OAuth rollout and kcube deployment.')).toBeInTheDocument();
    });

    // Mark action item done
    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    await waitFor(() => {
      expect(patchActionSpy).toHaveBeenCalledWith('77777777-7777-4777-8777-777777777777', 'done');
    });

    // Correct agent reply
    fireEvent.click(screen.getByRole('button', { name: /Correct this reply/i }));
    const corrInput = screen.getByPlaceholderText(/Enter the accurate fact/i);
    fireEvent.change(corrInput, { target: { value: 'We run Redis 7 Alpine with 64m limit.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Correction to Memory Vault/i }));

    await waitFor(() => {
      expect(correctTurnSpy).toHaveBeenCalledWith(
        '88888888-8888-4888-8888-888888888888',
        'We run Redis 7 Alpine with 64m limit.',
      );
      expect(screen.getByText(/written back to Context Vault/i)).toBeInTheDocument();
    });

    // Single-meeting Q&A
    const qaBox = screen.getByPlaceholderText(/What did Priya say/i);
    fireEvent.change(qaBox, { target: { value: 'What Redis version?' } });
    fireEvent.click(screen.getByRole('button', { name: /Ask This Meeting/i }));

    await waitFor(() => {
      expect(askSpy).toHaveBeenCalledWith(sampleMeeting.id, { question: 'What Redis version?' });
      expect(
        screen.getByText('Priya asked about the Redis version on kcube.'),
      ).toBeInTheDocument();
    });
  });

  it('Flow 5: VaultView edits persona, never-disclose boundaries, and tests Hybrid RAG search', async () => {
    vi.spyOn(apiClient, 'getPersona').mockResolvedValue({ persona: samplePersona });
    vi.spyOn(apiClient, 'getNeverDisclose').mockResolvedValue({
      rules: samplePersona.neverDiscloseRules,
    });
    vi.spyOn(apiClient, 'getWorkspaceAllowlists').mockResolvedValue({
      gmailAllowlist: samplePersona.gmailAllowlist,
      driveAllowlist: samplePersona.driveAllowlist,
    });
    vi.spyOn(apiClient, 'listContextDocuments').mockResolvedValue({ documents: [] });
    vi.spyOn(apiClient, 'getGoogleOAuthStatus').mockResolvedValue({
      connected: true,
      provider: 'google',
      scopes: ['calendar'],
      expiresAt: null,
      needsAuth: false,
      delegateEmail: 'kunal.ai@company.com',
    });

    const updatePersonaSpy = vi
      .spyOn(apiClient, 'updatePersona')
      .mockResolvedValue({ persona: samplePersona });
    const updateRulesSpy = vi.spyOn(apiClient, 'updateNeverDisclose').mockResolvedValue({
      rules: ['compensation', 'HR', 'board-deck'],
      persona: samplePersona,
    });
    const searchSpy = vi.spyOn(apiClient, 'searchContext').mockResolvedValue({
      results: [
        {
          chunkId: 'c1',
          documentId: 'd1',
          sourceType: 'vault',
          sourceId: 'manual-1',
          sensitivity: 'internal_only',
          chunkIndex: 0,
          content: 'OAuth rollout completed on Tuesday.',
          metadata: {},
          rrfScore: 0.0321,
          vectorRank: 1,
          bm25Rank: 1,
        },
      ],
      droppedRestrictedCount: 2,
      redactedRulesMatched: [],
    });

    render(<VaultView />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('Staff Backend Engineer')).toBeInTheDocument();
    });

    // Add Never-Disclose Rule & Save
    const ruleInput = screen.getByPlaceholderText(/compensation, HR reviews/i);
    fireEvent.change(ruleInput, { target: { value: 'board-deck' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Rule' }));
    fireEvent.click(screen.getByRole('button', { name: /Save Never-Disclose Rules/i }));

    await waitFor(() => {
      expect(updateRulesSpy).toHaveBeenCalledWith(['compensation', 'HR', 'board-deck']);
    });

    // Save Persona
    fireEvent.click(screen.getByRole('button', { name: /Save Persona Settings/i }));
    await waitFor(() => {
      expect(updatePersonaSpy).toHaveBeenCalledTimes(1);
    });

    // Run Hybrid RAG Search Tester
    const ragInput = screen.getByPlaceholderText(/What is the status of OAuth/i);
    fireEvent.change(ragInput, { target: { value: 'OAuth rollout' } });
    fireEvent.click(screen.getByRole('button', { name: /Run Search/i }));

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith({
        query: 'OAuth rollout',
        liveCall: true,
        limit: 8,
      });
      expect(screen.getByText('OAuth rollout completed on Tuesday.')).toBeInTheDocument();
      expect(screen.getByText('Dropped restricted: 2')).toBeInTheDocument();
    });
  });
});
