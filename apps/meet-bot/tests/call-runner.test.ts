import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { LiveTurnOrchestrator } from '@pikapi/ai-client';
import {
  OptimisticLockError,
  PikapiError,
  canTransition,
  type AgentTurnStatus,
  type BotCommand,
  type LiveMeetingEvent,
  type MeetingState,
  type OwnerPresencePolicy,
} from '@pikapi/core';
import type {
  AgentTurnRow,
  MeetingRow,
  PersonaProfileRow,
  TranscriptSegmentRow,
  UserRow,
} from '@pikapi/db';
import type {
  JoinMeetingOptions,
  MeetChatMessage,
  MeetingParticipant,
  MeetingTransport,
} from '@pikapi/transport';
import type { AudioPlaybackSink, STTProvider, TTSProvider } from '@pikapi/voice';
import { describe, expect, it, vi } from 'vitest';
import { LiveCallRunner } from '../src/call-runner.js';

class MockTransport extends EventEmitter implements MeetingTransport {
  public readonly audioInStream = new PassThrough();
  public readonly writtenFrames: Buffer[] = [];
  public flushCount = 0;
  public readonly audioOutSink: AudioPlaybackSink = {
    writeFrame: (frame) => {
      this.writtenFrames.push(Buffer.from(frame));
    },
    flush: () => {
      this.flushCount += 1;
    },
  };

  public muted = false;
  public muteCalls: boolean[] = [];
  public sentChats: string[] = [];
  public leaveReasons: string[] = [];
  public participants: MeetingParticipant[] = [];
  public activeSpeaker: MeetingParticipant | null = null;
  public joinBehavior: (transport: MockTransport, opts: JoinMeetingOptions) => Promise<void> =
    async (t) => {
      queueMicrotask(() => {
        t.emit('admitted');
      });
    };

  async join(options: JoinMeetingOptions): Promise<void> {
    await this.joinBehavior(this, options);
  }

  async leave(reason?: string): Promise<void> {
    this.leaveReasons.push(reason ?? 'unspecified');
    this.emit('disconnected', reason);
  }

  async mute(): Promise<void> {
    this.muted = true;
    this.muteCalls.push(true);
  }

  async unmute(): Promise<void> {
    this.muted = false;
    this.muteCalls.push(false);
  }

  isMuted(): boolean {
    return this.muted;
  }

  async sendChat(message: string): Promise<void> {
    this.sentChats.push(message);
  }

  async getParticipants(): Promise<MeetingParticipant[]> {
    return this.participants;
  }

  async getActiveSpeaker(): Promise<MeetingParticipant | null> {
    return this.activeSpeaker;
  }
}

class MockSTT extends EventEmitter implements STTProvider {
  public readonly name = 'mock-stt';
  public connected = false;
  public closed = false;
  public sentAudioBytes = 0;

  async connect(): Promise<void> {
    this.connected = true;
    this.emit('connected');
  }

  sendAudio(pcm16k: Buffer): void {
    this.sentAudioBytes += pcm16k.length;
  }

  keepAlive(): void {
    // noop
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
  }
}

class MockTTS implements TTSProvider {
  public readonly name = 'mock-tts';
  public synthesizedTexts: string[] = [];
  public chunkDelayMs = 0;

  async *synthesizeStream(textChunks: AsyncIterable<string>): AsyncIterable<Buffer> {
    for await (const chunk of textChunks) {
      this.synthesizedTexts.push(chunk);
      if (this.chunkDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.chunkDelayMs));
      }
      // Emit 2 x 640-byte frames (20ms each at 16kHz mono s16le)
      yield Buffer.alloc(1280, 1);
    }
  }
}

function createTestRepos(
  initialState: MeetingState = 'PREPARING',
  policy: OwnerPresencePolicy = 'shadow_notetaker',
) {
  let meeting: MeetingRow = {
    id: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    calendarEventId: 'cal-evt-1',
    meetUrl: 'https://meet.google.com/abc-defg-hij',
    title: 'Sprint Architecture Sync',
    description: null,
    attendeesJson: [],
    scheduledStart: new Date('2026-11-26T10:00:00Z'),
    scheduledEnd: new Date('2026-11-26T11:00:00Z'),
    state: initialState,
    version: 1,
    autoJoin: true,
    skipToday: false,
    morningNote: 'Q4 API freeze is Friday',
    compiledBriefJson: null,
    lastError: null,
    joinedAt: null,
    endedAt: null,
    createdAt: new Date('2026-11-26T09:00:00Z'),
    updatedAt: new Date('2026-11-26T09:00:00Z'),
  };

  const segments: TranscriptSegmentRow[] = [];
  const turns = new Map<string, AgentTurnRow>();
  const postCallEnqueued: Array<{ meetingId: string; userId: string }> = [];
  const events: LiveMeetingEvent[] = [];

  const user: UserRow = {
    id: meeting.userId,
    email: 'kunal@company.com',
    delegateEmail: 'kunal.ai@company.com',
    displayName: 'Kunal',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const persona: PersonaProfileRow = {
    id: '33333333-3333-4333-8333-333333333333',
    userId: meeting.userId,
    roleSummary: 'Engineering Lead',
    currentFocus: 'v2 rollout',
    styleGuide: 'Concise',
    styleExamplesJson: [],
    neverDiscloseRules: ['salary'],
    voiceId: 'voice-kunal-1',
    gmailAllowlist: [],
    driveAllowlist: [],
    ownerPresencePolicy: policy,
    dailyAutoJoinDefault: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return {
    get meeting() {
      return meeting;
    },
    segments,
    turns,
    postCallEnqueued,
    events,
    meetingRepo: {
      findById: async (id: string) => (id === meeting.id ? meeting : null),
      transitionState: async (input: {
        id: string;
        expectedVersion: number;
        toState: MeetingState;
        fromState?: MeetingState;
        lastError?: string | null;
        joinedAt?: Date | null;
        endedAt?: Date | null;
      }) => {
        if (!canTransition(meeting.state, input.toState)) {
          throw new Error(`Invalid transition ${meeting.state} -> ${input.toState}`);
        }
        meeting = {
          ...meeting,
          state: input.toState,
          version: meeting.version + 1,
          lastError: input.lastError !== undefined ? input.lastError : meeting.lastError,
          joinedAt: input.joinedAt !== undefined ? input.joinedAt : meeting.joinedAt,
          endedAt: input.endedAt !== undefined ? input.endedAt : meeting.endedAt,
        };
        return meeting;
      },
    },
    transcriptRepo: {
      appendSegment: async (input: {
        meetingId: string;
        speakerName: string;
        speakerEmail?: string | null;
        text: string;
        source?: 'audio' | 'chat';
        startedAtMs: number;
        endedAtMs?: number | null;
        isFinal?: boolean;
      }) => {
        const row: TranscriptSegmentRow = {
          id: `44444444-4444-4444-8444-${String(segments.length + 1).padStart(12, '0')}`,
          meetingId: input.meetingId,
          speakerName: input.speakerName,
          speakerEmail: input.speakerEmail ?? null,
          text: input.text,
          source: input.source ?? 'audio',
          startedAtMs: input.startedAtMs,
          endedAtMs: input.endedAtMs ?? null,
          isFinal: input.isFinal ?? true,
          createdAt: new Date(),
        };
        segments.push(row);
        return row;
      },
      getRecentFinalSegments: async () => segments.slice(-6),
    },
    agentTurnRepo: {
      create: async (input: {
        meetingId: string;
        tier: AgentTurnRow['tier'];
        channel: AgentTurnRow['channel'];
        spokenText?: string | null;
        status?: AgentTurnStatus;
      }) => {
        const id = `55555555-5555-4555-8555-${String(turns.size + 1).padStart(12, '0')}`;
        const row: AgentTurnRow = {
          id,
          meetingId: input.meetingId,
          triggerSegmentId: null,
          clefDecisionJson: null,
          tier: input.tier,
          channel: input.channel,
          spokenText: input.spokenText ?? null,
          citedChunkIds: [],
          status: input.status ?? 'pending',
          userCorrection: null,
          correctedAt: null,
          createdAt: new Date(),
        };
        turns.set(id, row);
        return row;
      },
      updateStatus: async (id: string, status: AgentTurnStatus, spokenText?: string | null) => {
        const existing = turns.get(id);
        if (!existing) return null;
        const updated = {
          ...existing,
          status,
          ...(spokenText !== undefined ? { spokenText } : {}),
        };
        turns.set(id, updated);
        return updated;
      },
    },
    userRepo: {
      findById: async () => user,
    },
    personaRepo: {
      findByUserId: async () => persona,
    },
    publishEvent: async (_channel: string, event: LiveMeetingEvent) => {
      events.push(event);
    },
    enqueuePostCall: async (payload: { meetingId: string; userId: string }) => {
      postCallEnqueued.push(payload);
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('LiveCallRunner', () => {
  it('posts single intro chat on admission, keeps mic muted except while speaking, reconciles active speakers, and handles barge-in', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Riya Patel', email: 'riya@company.com', isSpeaking: true, isSelf: false },
    ];
    transport.activeSpeaker = transport.participants[1]!;

    const stt = new MockSTT();
    const tts = new MockTTS();
    const turnId = '66666666-6666-4666-8666-666666666661';

    const cmdBox: { handler?: (cmd: BotCommand) => void } = {};

    const turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn<LiveTurnOrchestrator['handleTurnStream']>(async (input) => {
        if (input.segment.text.includes('API freeze')) {
          async function* sentences() {
            yield 'Kunal noted the v2 API freeze is scheduled for Friday.';
          }
          return {
            action: 'speak' as const,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
            clefDecision: {
              addressed: 'yes' as const,
              confidence: 0.94,
              tier: 'tier1_grounded_fact' as const,
              channel: 'voice' as const,
            },
            citedChunkIds: [],
            sentences: sentences(),
            completion: Promise.resolve({
              action: 'speak' as const,
              tier: 'tier1_grounded_fact' as const,
              channel: 'voice' as const,
              status: 'spoken' as const,
              clefDecision: null,
              spokenText: 'Kunal noted the v2 API freeze is scheduled for Friday.',
              sentences: ['Kunal noted the v2 API freeze is scheduled for Friday.'],
              citedChunkIds: [],
              turnId,
            }),
          };
        }

        async function* empty() {}
        return {
          action: 'silent' as const,
          tier: 'tier1_grounded_fact' as const,
          channel: 'silent' as const,
          clefDecision: {
            addressed: 'no' as const,
            confidence: 0.9,
            tier: 'tier1_grounded_fact' as const,
            channel: 'silent' as const,
          },
          citedChunkIds: [],
          sentences: empty(),
          completion: Promise.resolve({
            action: 'silent' as const,
            tier: 'tier1_grounded_fact' as const,
            channel: 'silent' as const,
            status: 'silent' as const,
            clefDecision: null,
            spokenText: null,
            sentences: [],
            citedChunkIds: [],
            turnId: null,
          }),
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
      heartbeatIntervalMs: 30,
      subscribeCommands: async (_ch, handler) => {
        cmdBox.handler = handler;
        return () => undefined;
      },
    });

    const runPromise = runner.run();

    await waitFor(() => transport.sentChats.length === 1 && stt.connected);
    expect(transport.sentChats[0]).toContain('Joining on behalf of Kunal');
    expect(transport.isMuted()).toBe(true);

    // Emit PCM audio -> forwarded to STT
    transport.audioInStream.write(Buffer.alloc(320));
    expect(stt.sentAudioBytes).toBe(320);

    // Non-addressed utterance -> persisted with reconciled Meet speaker name, stays silent
    stt.emit('final_utterance', {
      text: 'Let us review the metrics.',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 2000,
      confidence: 0.99,
    });
    await waitFor(() => repos.segments.length === 1);
    expect(repos.segments[0]?.speakerName).toBe('Riya Patel');
    expect(repos.segments[0]?.speakerEmail).toBe('riya@company.com');
    expect(tts.synthesizedTexts).toHaveLength(0);
    expect(transport.isMuted()).toBe(true);

    // Addressed utterance -> unmutes, speaks, re-mutes immediately
    stt.emit('final_utterance', {
      text: 'Kunal bot, when is the API freeze?',
      speakerIndex: 0,
      startedAtMs: 3000,
      endedAtMs: 4500,
      confidence: 0.98,
    });

    await waitFor(() => tts.synthesizedTexts.length === 1 && transport.writtenFrames.length > 0);
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && transport.isMuted());
    // Must have unmuted (false) then re-muted (true)
    expect(transport.muteCalls).toContain(false);
    expect(transport.muteCalls[transport.muteCalls.length - 1]).toBe(true);

    // Whisper command speaks via TTS and returns to mute
    cmdBox.handler?.({
      type: 'whisper',
      meetingId: repos.meeting.id,
      text: 'Yes, confirm Friday works for my team.',
      channel: 'voice',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    await waitFor(() => tts.synthesizedTexts.length === 2);
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && transport.isMuted());

    // Heartbeats emitted
    await waitFor(() => repos.events.some((e) => e.type === 'bot_heartbeat'));

    // Host ends call -> transitions to POST_PROCESSING and enqueues post-call synthesis
    transport.emit('host_ended', 'Meeting ended by host');
    const result = await runPromise;

    expect(result.exitReason).toBe('host_ended');
    expect(result.finalState).toBe('POST_PROCESSING');
    expect(result.introSent).toBe(true);
    expect(repos.postCallEnqueued).toEqual([
      { meetingId: repos.meeting.id, userId: repos.meeting.userId },
    ]);
    expect(stt.closed).toBe(true);
  });

  it('re-mutes immediately when human barge-in interrupts speech', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Sam Lee', email: 'sam@company.com', isSpeaking: true, isSelf: false },
    ];
    const stt = new MockSTT();
    const tts = new MockTTS();
    tts.chunkDelayMs = 250;

    const turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn(async () => {
        async function* sentences() {
          yield 'Sentence one is long enough to overlap.';
          yield 'Sentence two should be interrupted.';
          yield 'Sentence three should never play.';
          yield 'Sentence four should never play.';
        }
        return {
          action: 'speak' as const,
          tier: 'tier1_grounded_fact' as const,
          channel: 'voice' as const,
          clefDecision: null,
          citedChunkIds: [],
          sentences: sentences(),
          completion: Promise.resolve({
            action: 'speak' as const,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
            status: 'spoken' as const,
            clefDecision: null,
            spokenText: 'Sentence one',
            sentences: ['Sentence one'],
            citedChunkIds: [],
            turnId: '77777777-7777-4777-8777-777777777771',
          }),
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    stt.emit('final_utterance', {
      text: 'Kunal bot, give us the summary.',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 2000,
      confidence: 0.99,
    });

    await waitFor(() => runner.state === 'SPEAKING');
    // Simulate sustained human speech >350ms
    stt.emit('speech_started', { timestampMs: 2100 });
    await new Promise((r) => setTimeout(r, 420));

    await waitFor(() => transport.flushCount > 0 && transport.isMuted());
    expect(runner.state).toBe('ACTIVE_LISTENING');

    transport.emit('host_ended');
    await runPromise;
  });

  it('recovers from SPEAKING back to ACTIVE_LISTENING and re-mutes if TTS throws an error', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Sam Lee', email: 'sam@company.com', isSpeaking: true, isSelf: false },
    ];
    const stt = new MockSTT();
    const failingTts: TTSProvider = {
      name: 'failing-tts',
      synthesizeStream(): AsyncIterable<Buffer> {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              throw new Error('Deepgram Aura request failed: fetch failed');
            },
          }),
        };
      },
    };

    const turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn(async () => {
        async function* sentences() {
          yield 'Hello from Kunal.';
        }
        return {
          action: 'speak' as const,
          tier: 'tier1_grounded_fact' as const,
          channel: 'voice' as const,
          clefDecision: {
            addressed: 'yes' as const,
            confidence: 0.95,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
          },
          citedChunkIds: [],
          sentences: sentences(),
          completion: Promise.resolve({
            action: 'speak' as const,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
            status: 'spoken' as const,
            clefDecision: null,
            spokenText: 'Hello from Kunal.',
            sentences: ['Hello from Kunal.'],
            citedChunkIds: [],
            turnId: '99999999-9999-4999-8999-999999999991',
          }),
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts: failingTts,
      turnOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    stt.emit('final_utterance', {
      text: 'Hello, Kunal.',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 1500,
      confidence: 0.99,
    });

    // Wait for unmute attempt + recovery back to ACTIVE_LISTENING and muted
    await waitFor(() => transport.muteCalls.includes(false));
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && transport.isMuted());

    const stateTransitions = repos.events
      .filter((e) => e.type === 'state_changed')
      .map((e) => `${e.fromState}->${e.toState}`);
    expect(stateTransitions).toContain('ACTIVE_LISTENING->SPEAKING');
    expect(stateTransitions).toContain('SPEAKING->ACTIVE_LISTENING');

    transport.emit('host_ended');
    await runPromise;
  });

  it('switches to SHADOW_NOTETAKER when owner joins (and exits immediately on auto_leave)', async () => {
    // Part A: shadow_notetaker
    const reposShadow = createTestRepos('PREPARING', 'shadow_notetaker');
    const transportShadow = new MockTransport();
    transportShadow.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Alex', email: 'alex@company.com', isSpeaking: false, isSelf: false },
    ];
    const sttShadow = new MockSTT();
    const ttsShadow = new MockTTS();
    const orchestratorSpy = vi.fn();

    const runnerShadow = new LiveCallRunner({
      meeting: reposShadow.meeting,
      transport: transportShadow,
      stt: sttShadow,
      tts: ttsShadow,
      turnOrchestrator: { handleTurnStream: orchestratorSpy },
      meetingRepo: reposShadow.meetingRepo,
      transcriptRepo: reposShadow.transcriptRepo,
      userRepo: reposShadow.userRepo,
      personaRepo: reposShadow.personaRepo,
      publishEvent: reposShadow.publishEvent,
    });

    const p1 = runnerShadow.run();
    await waitFor(() => runnerShadow.state === 'ACTIVE_LISTENING');

    const ownerParticipant: MeetingParticipant = {
      name: 'Kunal',
      email: 'kunal@company.com',
      isSpeaking: false,
      isSelf: false,
    };
    transportShadow.participants.push(ownerParticipant);
    transportShadow.emit('participant_joined', ownerParticipant);

    await waitFor(() => runnerShadow.state === 'SHADOW_NOTETAKER');
    expect(runnerShadow.isOwnerPresent).toBe(true);

    // Utterance while owner present must NOT trigger turnOrchestrator
    sttShadow.emit('final_utterance', {
      text: 'Kunal bot, answer this!',
      speakerIndex: 1,
      startedAtMs: 1000,
      endedAtMs: 1500,
      confidence: 0.99,
    });
    await waitFor(() => reposShadow.segments.length === 1);
    expect(orchestratorSpy).not.toHaveBeenCalled();

    transportShadow.emit('host_ended');
    await p1;

    // Part B: auto_leave policy
    const reposAutoLeave = createTestRepos('PREPARING', 'auto_leave');
    const transportAutoLeave = new MockTransport();
    transportAutoLeave.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Alex', email: 'alex@company.com', isSpeaking: false, isSelf: false },
    ];

    const runnerAutoLeave = new LiveCallRunner({
      meeting: reposAutoLeave.meeting,
      transport: transportAutoLeave,
      stt: new MockSTT(),
      tts: new MockTTS(),
      turnOrchestrator: { handleTurnStream: orchestratorSpy },
      meetingRepo: reposAutoLeave.meetingRepo,
      transcriptRepo: reposAutoLeave.transcriptRepo,
      userRepo: reposAutoLeave.userRepo,
      personaRepo: reposAutoLeave.personaRepo,
      enqueuePostCall: reposAutoLeave.enqueuePostCall,
    });

    const p2 = runnerAutoLeave.run();
    await waitFor(() => runnerAutoLeave.state === 'ACTIVE_LISTENING');
    transportAutoLeave.participants.push(ownerParticipant);
    transportAutoLeave.emit('participant_joined', ownerParticipant);

    const res2 = await p2;
    expect(res2.exitReason).toBe('owner_auto_leave');
    expect(res2.finalState).toBe('POST_PROCESSING');
    expect(reposAutoLeave.postCallEnqueued).toHaveLength(1);
  });

  it('exits cleanly on empty room timeout and transitions to POST_PROCESSING', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Peer', email: 'peer@company.com', isSpeaking: false, isSelf: false },
    ];

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt: new MockSTT(),
      tts: new MockTTS(),
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      enqueuePostCall: repos.enqueuePostCall,
      emptyRoomTimeoutMs: 40,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    // Last peer leaves -> only bot remains
    const leftPeer = transport.participants.pop()!;
    transport.emit('participant_left', leftPeer);

    const result = await runPromise;
    expect(result.exitReason).toBe('empty_room');
    expect(result.finalState).toBe('POST_PROCESSING');
    expect(repos.postCallEnqueued).toHaveLength(1);
  });

  it('emits lobby 2m warning alert and exits cleanly on 5m lobby timeout with FAILED state', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.joinBehavior = async (t) => {
      queueMicrotask(() => {
        t.emit('lobby_waiting');
      });
    };

    const warnings: number[] = [];
    const timeouts: number[] = [];

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt: new MockSTT(),
      tts: new MockTTS(),
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      lobbyWarningMs: 25,
      lobbyTimeoutMs: 70,
      onLobbyWarning: ({ waitedMs }) => {
        warnings.push(waitedMs);
      },
      onLobbyTimeout: ({ waitedMs }) => {
        timeouts.push(waitedMs);
      },
    });

    const result = await runner.run();
    expect(result.exitReason).toBe('lobby_timeout');
    expect(result.finalState).toBe('FAILED');
    expect(result.introSent).toBe(false);
    expect(warnings).toEqual([25]);
    expect(timeouts).toEqual([70]);
    expect(
      repos.events.some((e) => e.type === 'bot_error' && e.code === 'LOBBY_WAIT_WARNING'),
    ).toBe(true);
  });

  it('enforces kill-switch mute/unmute, approve_tier2, deny_tier2, and manual leave commands', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Peer', email: 'peer@company.com', isSpeaking: false, isSelf: false },
    ];
    const tts = new MockTTS();
    const cmdBox: { handler?: (cmd: BotCommand) => void } = {};

    // Seed pending tier2 turns
    const approvedTurn = await repos.agentTurnRepo.create({
      meetingId: repos.meeting.id,
      tier: 'tier2_commitment_or_approval',
      channel: 'voice',
      spokenText: 'Deferred',
      status: 'deferred',
    });
    const deniedTurn = await repos.agentTurnRepo.create({
      meetingId: repos.meeting.id,
      tier: 'tier2_commitment_or_approval',
      channel: 'voice',
      spokenText: 'Deferred',
      status: 'deferred',
    });

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt: new MockSTT(),
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      subscribeCommands: async (_ch, handler) => {
        cmdBox.handler = handler;
        return () => undefined;
      },
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && cmdBox.handler !== undefined);

    // Kill-switch mute blocks whisper speech
    cmdBox.handler!({
      type: 'mute',
      meetingId: repos.meeting.id,
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    expect(runner.isAgentMuted).toBe(true);

    cmdBox.handler!({
      type: 'whisper',
      meetingId: repos.meeting.id,
      text: 'Should not speak while muted',
      channel: 'voice',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(tts.synthesizedTexts).toHaveLength(0);

    // Unmute then approve tier2
    cmdBox.handler!({
      type: 'unmute',
      meetingId: repos.meeting.id,
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    expect(runner.isAgentMuted).toBe(false);

    cmdBox.handler!({
      type: 'approve_tier2',
      meetingId: repos.meeting.id,
      turnId: approvedTurn.id,
      replyText: 'Approved for Q4 release.',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    await waitFor(
      () =>
        tts.synthesizedTexts.includes('Approved for Q4 release.') &&
        repos.turns.get(approvedTurn.id)?.status === 'spoken',
    );
    expect(repos.turns.get(approvedTurn.id)?.status).toBe('spoken');

    // Deny tier2 marks cancelled
    cmdBox.handler!({
      type: 'deny_tier2',
      meetingId: repos.meeting.id,
      turnId: deniedTurn.id,
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    await waitFor(() => repos.turns.get(deniedTurn.id)?.status === 'cancelled');

    // Chat message in Meet chat gets recorded
    const chatMsg: MeetChatMessage = {
      id: 'chat-1',
      senderName: 'Peer',
      text: 'FYI link shared',
      timestampMs: 5000,
      isSelf: false,
    };
    transport.emit('chat_message', chatMsg);
    await waitFor(() =>
      repos.segments.some((s) => s.source === 'chat' && s.text === 'FYI link shared'),
    );

    // Manual leave exits cleanly
    cmdBox.handler!({
      type: 'leave',
      meetingId: repos.meeting.id,
      reason: 'Stop from cockpit',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });
    const res = await runPromise;
    expect(res.exitReason).toBe('manual_leave');
    expect(res.finalState).toBe('POST_PROCESSING');
  });

  it('keeps call alive when utterances arrive even if participant count is 0, and stays active in shared-account mode', async () => {
    const repos = createTestRepos('PREPARING', 'shadow_notetaker');
    // Configure shared-account mode: owner email === delegate email
    const origFindById = repos.userRepo.findById;
    repos.userRepo.findById = async () => {
      const u = await origFindById();
      return { ...u, email: 'kunal@namaskarai.in', delegateEmail: 'kunal@namaskarai.in' };
    };

    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal', email: 'kunal@namaskarai.in', isSpeaking: false, isSelf: true },
    ];
    const stt = new MockSTT();
    const tts = new MockTTS();
    const receivedInputs: Array<{ delegateEmail?: string | null; text: string }> = [];

    const turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn<LiveTurnOrchestrator['handleTurnStream']>(async (input) => {
        receivedInputs.push({
          delegateEmail: input.delegateEmail,
          text: input.segment.text,
        });
        async function* sentences() {
          yield 'Hi there, joining on behalf of Kunal.';
        }
        return {
          action: 'speak' as const,
          tier: 'tier1_grounded_fact' as const,
          channel: 'voice' as const,
          clefDecision: {
            addressed: 'yes' as const,
            confidence: 0.95,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
          },
          citedChunkIds: [],
          sentences: sentences(),
          completion: Promise.resolve({
            action: 'speak' as const,
            tier: 'tier1_grounded_fact' as const,
            channel: 'voice' as const,
            status: 'spoken' as const,
            clefDecision: null,
            spokenText: 'Hi there, joining on behalf of Kunal.',
            sentences: ['Hi there, joining on behalf of Kunal.'],
            citedChunkIds: [],
            turnId: '88888888-8888-4888-8888-888888888881',
          }),
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
      emptyRoomTimeoutMs: 80,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    // Peer sharing the same email joins -> must NOT trigger SHADOW_NOTETAKER in shared-account mode
    const sameAccountPeer: MeetingParticipant = {
      id: 'peer-1',
      name: 'Kunal',
      email: 'kunal@namaskarai.in',
      isSpeaking: true,
      isSelf: false,
    };
    transport.participants.push(sameAccountPeer);
    transport.emit('participant_joined', sameAccountPeer);
    await new Promise((r) => setTimeout(r, 20));
    expect(runner.state).toBe('ACTIVE_LISTENING');
    expect(runner.isOwnerPresent).toBe(false);

    // Even if DOM temporarily reports 0 non-self participants, utterances keep resetting emptyRoomTimer
    transport.participants.pop();
    transport.emit('participant_left', sameAccountPeer);
    await new Promise((r) => setTimeout(r, 45));

    stt.emit('final_utterance', {
      text: 'Hello, Kunal.',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 1800,
      confidence: 0.99,
    });
    await waitFor(() => receivedInputs.length === 1 && tts.synthesizedTexts.length === 1);
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && transport.isMuted());
    expect(receivedInputs[0]?.delegateEmail).toBeNull();

    // End call cleanly
    transport.emit('host_ended');
    const result = await runPromise;
    expect(result.exitReason).toBe('host_ended');
  });

  it('recovers from OptimisticLockError on concurrent version bump by re-fetching meeting state', async () => {
    const transport = new MockTransport();
    const stt = new MockSTT();
    const tts = new MockTTS();
    const repos = createTestRepos();

    // Simulate API/scheduler bumping version from 1 -> 2 before bot transitions to JOINING
    let conflictInjected = false;
    const origTransition = repos.meetingRepo.transitionState;
    repos.meetingRepo.transitionState = async (input) => {
      if (!conflictInjected && input.toState === 'JOINING') {
        conflictInjected = true;
        repos.meeting.version = 2;
        throw new OptimisticLockError('meeting', input.id, input.expectedVersion);
      }
      return origTransition(input);
    };

    const runner = new LiveCallRunner({
      meeting: { ...repos.meeting },
      transport,
      stt,
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
      emptyRoomTimeoutMs: 60_000,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');
    expect(conflictInjected).toBe(true);
    expect(repos.meeting.version).toBeGreaterThanOrEqual(4);

    transport.emit('host_ended');
    const result = await runPromise;
    expect(result.exitReason).toBe('host_ended');
    expect(result.finalState).toBe('POST_PROCESSING');
  });

  it('supports requestStop() graceful shutdown and retries enqueuePostCall once on transient failure', async () => {
    const transport = new MockTransport();
    const stt = new MockSTT();
    const tts = new MockTTS();
    const repos = createTestRepos();

    let enqueueAttempts = 0;
    const flakyEnqueue = vi.fn(async (payload: { meetingId: string; userId: string }) => {
      enqueueAttempts += 1;
      if (enqueueAttempts === 1) {
        throw new Error('Transient Redis timeout');
      }
      await repos.enqueuePostCall(payload);
    });

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: flakyEnqueue,
      emptyRoomTimeoutMs: 60_000,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    await runner.requestStop('worker_shutdown_SIGTERM');
    const result = await runPromise;

    expect(result.exitReason).toBe('manual_leave');
    expect(result.finalState).toBe('POST_PROCESSING');
    expect(enqueueAttempts).toBe(2);
    expect(repos.postCallEnqueued).toHaveLength(1);
  });

  it('marks whisper and approve_tier2 turns as failed and emits bot_error when speech fails', async () => {
    const transport = new MockTransport();
    transport.unmute = async () => {
      throw new Error('Mic button not found');
    };
    const stt = new MockSTT();
    const tts = new MockTTS();
    const repos = createTestRepos();

    let commandHandler: ((cmd: BotCommand) => void) | null = null;
    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      publishEvent: repos.publishEvent,
      subscribeCommands: async (_ch, handler) => {
        commandHandler = handler;
        return () => undefined;
      },
      enqueuePostCall: repos.enqueuePostCall,
      emptyRoomTimeoutMs: 60_000,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && commandHandler !== null);

    commandHandler!({
      type: 'whisper',
      meetingId: repos.meeting.id,
      text: 'Tell them we ship Friday',
      channel: 'voice',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });

    const tier2Turn = await repos.agentTurnRepo.create({
      meetingId: repos.meeting.id,
      tier: 'tier2_commitment_or_approval',
      channel: 'voice',
      spokenText: 'Approved for Friday.',
      status: 'pending',
    });
    commandHandler!({
      type: 'approve_tier2',
      meetingId: repos.meeting.id,
      turnId: tier2Turn.id,
      replyText: 'Approved for Friday.',
      issuedAt: new Date().toISOString(),
      issuedBy: 'kunal@company.com',
    });

    await waitFor(
      () =>
        Array.from(repos.turns.values()).filter((t) => t.status === 'failed').length === 2 &&
        repos.events.filter((e) => e.type === 'bot_error').length >= 2,
    );

    const botErrorCodes = repos.events
      .filter((e): e is Extract<LiveMeetingEvent, { type: 'bot_error' }> => e.type === 'bot_error')
      .map((e) => e.code);
    expect(botErrorCodes).toContain('WHISPER_SPEECH_FAILED');
    expect(botErrorCodes).toContain('TIER2_SPEECH_FAILED');

    transport.emit('host_ended');
    await runPromise;
  });

  it('classifies PikapiError(LOBBY_DENIED) from transport.join() as lobby_denied and transitions to FAILED', async () => {
    const transport = new MockTransport();
    transport.join = async () => {
      throw new PikapiError('LOBBY_DENIED', 'Host denied request to join meeting');
    };
    const stt = new MockSTT();
    const tts = new MockTTS();
    const repos = createTestRepos();

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
    });

    const result = await runner.run();
    expect(result.exitReason).toBe('lobby_denied');
    expect(result.finalState).toBe('FAILED');
  });

  it('transitions to FAILED instead of stranding in JOINING when requestStop aborts pre-admission join', async () => {
    const transport = new MockTransport();
    let rejectJoin: ((err: Error) => void) | null = null;
    transport.join = () =>
      new Promise<void>((_resolve, reject) => {
        rejectJoin = reject;
      });
    transport.leave = async () => {
      rejectJoin?.(new PikapiError('TRANSPORT_ABORTED', 'Transport left during browser launch'));
    };

    const stt = new MockSTT();
    const tts = new MockTTS();
    const repos = createTestRepos();

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      publishEvent: repos.publishEvent,
      enqueuePostCall: repos.enqueuePostCall,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'JOINING');

    await runner.requestStop('cancelled_before_admission');
    const result = await runPromise;
    expect(result.exitReason).toBe('manual_leave');
    expect(result.finalState).toBe('FAILED');
    expect(repos.postCallEnqueued).toHaveLength(0);
  });

  it('waits past scheduledStart + initialEmptyRoomTimeoutMs on early join, then uses shorter emptyRoomTimeoutMs after peers leave', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
    ];

    const baseNow = Date.now();
    // Meeting starts 80ms in the future (early join), initial grace is 60ms -> total 140ms before exit if nobody joins
    const earlyMeeting = {
      ...repos.meeting,
      scheduledStart: new Date(baseNow + 80),
    };

    const runner = new LiveCallRunner({
      meeting: earlyMeeting,
      transport,
      stt: new MockSTT(),
      tts: new MockTTS(),
      turnOrchestrator: { handleTurnStream: vi.fn() },
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      enqueuePostCall: repos.enqueuePostCall,
      initialEmptyRoomTimeoutMs: 60,
      emptyRoomTimeoutMs: 35,
      now: () => baseNow,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    // After 70ms (past the 35ms post-meeting timeout AND past 60ms initial grace alone), bot must STILL be waiting because scheduledStart is 80ms away
    await new Promise((r) => setTimeout(r, 70));
    expect(runner.state).toBe('ACTIVE_LISTENING');

    // A teammate arrives, then leaves -> switches to shorter 35ms emptyRoomTimeoutMs
    const peer: MeetingParticipant = {
      id: 'peer-1',
      name: 'Teammate',
      email: 'teammate@company.com',
      isSpeaking: false,
      isSelf: false,
    };
    transport.participants.push(peer);
    transport.emit('participant_joined', peer);
    await new Promise((r) => setTimeout(r, 15));

    transport.participants.pop();
    transport.emit('participant_left', peer);

    const result = await runPromise;
    expect(result.exitReason).toBe('empty_room');
    expect(result.finalState).toBe('POST_PROCESSING');
  });

  it('does not collapse distinct Deepgram speakerIndex IDs onto the same stuck activeSpeaker name', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    const peerA: MeetingParticipant = {
      name: 'Mohammed Imran',
      email: 'imran@company.com',
      isSpeaking: true,
      isSelf: false,
    };
    const peerB: MeetingParticipant = {
      name: 'Priya Shah',
      email: 'priya@company.com',
      isSpeaking: false,
      isSelf: false,
    };
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      peerA,
      peerB,
    ];
    transport.activeSpeaker = peerA;

    const stt = new MockSTT();
    const silentOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn(async () => {
        async function* empty() {}
        return {
          action: 'silent' as const,
          tier: 'tier3_unknown_or_restricted' as const,
          channel: 'silent' as const,
          clefDecision: null,
          citedChunkIds: [],
          sentences: empty(),
          completion: Promise.resolve({
            action: 'silent' as const,
            tier: 'tier3_unknown_or_restricted' as const,
            channel: 'silent' as const,
            status: 'silent' as const,
            clefDecision: null,
            spokenText: null,
            sentences: [],
            citedChunkIds: [],
            turnId: null,
          }),
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts: new MockTTS(),
      turnOrchestrator: silentOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      emptyRoomTimeoutMs: 60_000,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING' && stt.connected);

    // Speaker 0 claims Mohammed Imran
    stt.emit('final_utterance', {
      text: 'First speaker line.',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 2000,
      confidence: 0.99,
    });
    await waitFor(() => repos.segments.length === 1);
    expect(repos.segments[0]?.speakerName).toBe('Mohammed Imran');

    // Speaker 1 speaks while DOM activeSpeaker is STILL stuck on Mohammed Imran -> must NOT duplicate Mohammed
    stt.emit('final_utterance', {
      text: 'Second speaker line.',
      speakerIndex: 1,
      startedAtMs: 3000,
      endedAtMs: 4000,
      confidence: 0.99,
    });
    await waitFor(() => repos.segments.length === 2);
    expect(repos.segments[1]?.speakerName).toBe('Speaker 1');

    // Later DOM activeSpeaker updates to Priya Shah -> Speaker 1 now cleanly binds to Priya Shah
    transport.activeSpeaker = peerB;
    stt.emit('final_utterance', {
      text: 'Second speaker again.',
      speakerIndex: 1,
      startedAtMs: 5000,
      endedAtMs: 6000,
      confidence: 0.99,
    });
    await waitFor(() => repos.segments.length === 3);
    expect(repos.segments[2]?.speakerName).toBe('Priya Shah');

    transport.emit('host_ended');
    await runPromise;
  });

  it('closes handle.sentences on barge-in interruption so orchestrator finally persists interrupted_barge_in turn', async () => {
    const repos = createTestRepos();
    const transport = new MockTransport();
    transport.participants = [
      { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
      { name: 'Sam Lee', email: 'sam@company.com', isSpeaking: true, isSelf: false },
    ];
    const stt = new MockSTT();
    const tts = new MockTTS();
    tts.chunkDelayMs = 200;

    let sentencesClosed = false;
    const turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'> = {
      handleTurnStream: vi.fn(async () => {
        let resolveCompletion!: (val: {
          action: 'speak';
          tier: 'tier1_grounded_fact';
          channel: 'voice';
          status: 'spoken';
          clefDecision: null;
          spokenText: string;
          sentences: string[];
          citedChunkIds: string[];
          turnId: string;
        }) => void;
        const completion = new Promise<Parameters<typeof resolveCompletion>[0]>((res) => {
          resolveCompletion = res;
        });

        let releaseWait: (() => void) | null = null;
        async function* sentences() {
          try {
            yield 'Kunal is in class right now.';
            // Suspend waiting for second sentence until interrupted via abort()
            await new Promise<void>((r) => {
              releaseWait = r;
              const t = setTimeout(r, 5000);
              t.unref?.();
            });
            yield 'He will follow up later.';
          } finally {
            sentencesClosed = true;
            const created = await repos.agentTurnRepo.create({
              meetingId: repos.meeting.id,
              tier: 'tier1_grounded_fact',
              channel: 'voice',
              spokenText: 'Kunal is in class right now.',
              status: 'spoken',
            });
            resolveCompletion({
              action: 'speak',
              tier: 'tier1_grounded_fact',
              channel: 'voice',
              status: 'spoken',
              clefDecision: null,
              spokenText: 'Kunal is in class right now.',
              sentences: ['Kunal is in class right now.'],
              citedChunkIds: [],
              turnId: created.id,
            });
          }
        }

        return {
          action: 'speak' as const,
          tier: 'tier1_grounded_fact' as const,
          channel: 'voice' as const,
          clefDecision: null,
          citedChunkIds: [],
          sentences: sentences(),
          completion,
          abort: () => {
            releaseWait?.();
          },
        };
      }),
    };

    const runner = new LiveCallRunner({
      meeting: repos.meeting,
      transport,
      stt,
      tts,
      turnOrchestrator,
      meetingRepo: repos.meetingRepo,
      transcriptRepo: repos.transcriptRepo,
      agentTurnRepo: repos.agentTurnRepo,
      userRepo: repos.userRepo,
      personaRepo: repos.personaRepo,
      publishEvent: repos.publishEvent,
      emptyRoomTimeoutMs: 60_000,
    });

    const runPromise = runner.run();
    await waitFor(() => runner.state === 'ACTIVE_LISTENING');

    stt.emit('final_utterance', {
      text: 'Kunal, are you there?',
      speakerIndex: 0,
      startedAtMs: 1000,
      endedAtMs: 2000,
      confidence: 0.99,
    });

    await waitFor(() => runner.state === 'SPEAKING');
    stt.emit('speech_started', { timestampMs: 2200 });
    await new Promise((r) => setTimeout(r, 420));

    await waitFor(() => sentencesClosed && repos.turns.size === 1);
    const saved = Array.from(repos.turns.values())[0]!;
    expect(saved.spokenText).toBe('Kunal is in class right now.');
    await waitFor(() => repos.turns.get(saved.id)?.status === 'interrupted_barge_in');

    transport.emit('host_ended');
    await runPromise;
  });
});
