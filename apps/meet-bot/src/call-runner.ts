import { randomUUID } from 'node:crypto';
import type { LiveTurnOrchestrator } from '@pikapi/ai-client';
import {
  OptimisticLockError,
  PikapiError,
  canTransition,
  createLogger,
  type AgentTurnStatus,
  type BotCommand,
  type LiveMeetingEvent,
  type Logger,
  type MeetingState,
  type OwnerPresencePolicy,
  type PreCallBrief,
} from '@pikapi/core';
import type {
  AgentTurnRepository,
  MeetingRepository,
  MeetingRow,
  PersonaProfileRepository,
  PersonaProfileRow,
  TranscriptRepository,
  UserRepository,
} from '@pikapi/db';
import {
  DelegateAuthRequiredError,
  type MeetChatMessage,
  type MeetingParticipant,
  type MeetingTransport,
} from '@pikapi/transport';
import {
  AudioTurnController,
  type STTProvider,
  type TTSProvider,
  type FinalUtteranceEvent,
} from '@pikapi/voice';
import {
  buildIntroAnnouncement,
  meetingCommandsChannel,
  meetingEventsChannel,
} from './constants.js';

export const DEFAULT_EMPTY_ROOM_TIMEOUT_MS = 60_000;
export const DEFAULT_INITIAL_EMPTY_ROOM_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_LOBBY_WARNING_MS = 120_000;
export const DEFAULT_LOBBY_TIMEOUT_MS = 300_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_CALL_JOIN_TIMEOUT_MS = 90_000;
export const DEFAULT_TURN_DRAIN_TIMEOUT_MS = 5_000;
const MAX_STATE_TRANSITION_RETRIES = 3;

export type CallExitReason =
  | 'host_ended'
  | 'empty_room'
  | 'lobby_timeout'
  | 'lobby_denied'
  | 'manual_leave'
  | 'owner_auto_leave'
  | 'needs_auth'
  | 'error';

export interface LiveCallResult {
  meetingId: string;
  exitReason: CallExitReason;
  finalState: MeetingState;
  introSent: boolean;
  transcriptSegmentsCount: number;
  spokenTurnsCount: number;
  error?: string;
}

export interface LiveCallRunnerDeps {
  meeting: Pick<
    MeetingRow,
    | 'id'
    | 'userId'
    | 'meetUrl'
    | 'title'
    | 'state'
    | 'version'
    | 'compiledBriefJson'
    | 'morningNote'
  > & { scheduledStart?: Date | null };
  transport: MeetingTransport;
  stt: STTProvider;
  tts: TTSProvider;
  turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'>;
  meetingRepo: Pick<MeetingRepository, 'findById' | 'transitionState'>;
  transcriptRepo: Pick<TranscriptRepository, 'appendSegment' | 'getRecentFinalSegments'>;
  agentTurnRepo?: Pick<AgentTurnRepository, 'create' | 'updateStatus'>;
  personaRepo?: Pick<PersonaProfileRepository, 'findByUserId'>;
  userRepo?: Pick<UserRepository, 'findById'>;
  audioTurnController?: AudioTurnController;
  publishEvent?: (channel: string, event: LiveMeetingEvent) => Promise<void>;
  subscribeCommands?: (
    channel: string,
    handler: (command: BotCommand) => void,
  ) => Promise<() => Promise<void> | void>;
  enqueuePostCall?: (payload: { meetingId: string; userId: string }) => Promise<void>;
  onLobbyWarning?: (info: { meetingId: string; waitedMs: number }) => void | Promise<void>;
  onLobbyTimeout?: (info: { meetingId: string; waitedMs: number }) => void | Promise<void>;
  workerId?: string;
  ownerEmail?: string;
  ownerName?: string;
  delegateEmail?: string;
  ownerPresencePolicy?: OwnerPresencePolicy;
  emptyRoomTimeoutMs?: number;
  initialEmptyRoomTimeoutMs?: number;
  lobbyWarningMs?: number;
  lobbyTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  joinTimeoutMs?: number;
  turnPauseWaitMaxMs?: number;
  bargeInThresholdMs?: number;
  requireTranscriptForBargeIn?: boolean;
  trailingSilenceFrames?: number;
  fadeOutMs?: number;
  now?: () => number;
  logger?: Logger;
}

export class LiveCallRunner {
  private readonly meeting: LiveCallRunnerDeps['meeting'];
  private readonly transport: MeetingTransport;
  private readonly stt: STTProvider;
  private readonly tts: TTSProvider;
  private readonly turnOrchestrator: Pick<LiveTurnOrchestrator, 'handleTurnStream'>;
  private readonly meetingRepo: Pick<MeetingRepository, 'findById' | 'transitionState'>;
  private readonly transcriptRepo: Pick<
    TranscriptRepository,
    'appendSegment' | 'getRecentFinalSegments'
  >;
  private readonly agentTurnRepo?: Pick<AgentTurnRepository, 'create' | 'updateStatus'>;
  private readonly personaRepo?: Pick<PersonaProfileRepository, 'findByUserId'>;
  private readonly userRepo?: Pick<UserRepository, 'findById'>;
  private readonly audioTurnController: AudioTurnController;
  private readonly publishEventFn?: (channel: string, event: LiveMeetingEvent) => Promise<void>;
  private readonly subscribeCommandsFn?: LiveCallRunnerDeps['subscribeCommands'];
  private readonly enqueuePostCall?: (payload: {
    meetingId: string;
    userId: string;
  }) => Promise<void>;
  private readonly onLobbyWarning?: (info: {
    meetingId: string;
    waitedMs: number;
  }) => void | Promise<void>;
  private readonly onLobbyTimeout?: (info: {
    meetingId: string;
    waitedMs: number;
  }) => void | Promise<void>;

  private readonly workerId: string;
  private ownerEmail?: string;
  private ownerName: string;
  private delegateEmail?: string;
  private ownerPresencePolicy: OwnerPresencePolicy;
  private readonly emptyRoomTimeoutMs: number;
  private readonly initialEmptyRoomTimeoutMs: number;
  private readonly lobbyWarningMs: number;
  private readonly lobbyTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly joinTimeoutMs: number;
  private readonly turnPauseWaitMaxMs: number;
  private readonly now: () => number;
  private readonly logger: Logger;

  private currentState: MeetingState;
  private currentVersion: number;
  private persona: PersonaProfileRow | null = null;
  private compiledBrief: PreCallBrief | null = null;

  private introSent = false;
  private hasSeenOtherParticipant = false;
  private admittedHandled = false;
  private ownerPresent = false;
  private agentMuted = false;
  private stopping = false;
  private sttConnected = false;
  private transcriptSegmentsCount = 0;
  private spokenTurnsCount = 0;

  private activeSpeakingTurnId: string | null = null;
  private activeTurnAbort: (() => void) | null = null;
  private lastActiveSpeaker: MeetingParticipant | null = null;
  private readonly speakerMap = new Map<number, { name: string; email: string | null }>();
  private readonly recentTurns: Array<{ speakerName: string; text: string }> = [];

  private turnQueue: Promise<void> = Promise.resolve();
  private stateTransitionChain: Promise<void> = Promise.resolve();
  private runCompletionPromise: Promise<LiveCallResult> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private emptyRoomTimer: NodeJS.Timeout | null = null;
  private lobbyWarningTimer: NodeJS.Timeout | null = null;
  private lobbyTimeoutTimer: NodeJS.Timeout | null = null;

  private exitPromiseResolve: ((reason: CallExitReason) => void) | null = null;
  private exitReason: CallExitReason | null = null;
  private unsubscribeCommands: (() => Promise<void> | void) | null = null;
  private detachSttBargeIn: (() => void) | null = null;

  constructor(deps: LiveCallRunnerDeps) {
    this.meeting = deps.meeting;
    this.transport = deps.transport;
    this.stt = deps.stt;
    this.tts = deps.tts;
    this.turnOrchestrator = deps.turnOrchestrator;
    this.meetingRepo = deps.meetingRepo;
    this.transcriptRepo = deps.transcriptRepo;
    this.agentTurnRepo = deps.agentTurnRepo;
    this.personaRepo = deps.personaRepo;
    this.userRepo = deps.userRepo;
    this.publishEventFn = deps.publishEvent;
    this.subscribeCommandsFn = deps.subscribeCommands;
    this.enqueuePostCall = deps.enqueuePostCall;
    this.onLobbyWarning = deps.onLobbyWarning;
    this.onLobbyTimeout = deps.onLobbyTimeout;

    this.workerId = deps.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.ownerEmail = deps.ownerEmail;
    this.ownerName = deps.ownerName ?? 'Kunal';
    this.delegateEmail = deps.delegateEmail;
    this.ownerPresencePolicy = deps.ownerPresencePolicy ?? 'shadow_notetaker';
    this.emptyRoomTimeoutMs = deps.emptyRoomTimeoutMs ?? DEFAULT_EMPTY_ROOM_TIMEOUT_MS;
    this.initialEmptyRoomTimeoutMs =
      deps.initialEmptyRoomTimeoutMs ??
      (deps.emptyRoomTimeoutMs !== undefined
        ? deps.emptyRoomTimeoutMs
        : DEFAULT_INITIAL_EMPTY_ROOM_TIMEOUT_MS);
    this.lobbyWarningMs = deps.lobbyWarningMs ?? DEFAULT_LOBBY_WARNING_MS;
    this.lobbyTimeoutMs = deps.lobbyTimeoutMs ?? DEFAULT_LOBBY_TIMEOUT_MS;
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.joinTimeoutMs = deps.joinTimeoutMs ?? DEFAULT_CALL_JOIN_TIMEOUT_MS;
    this.turnPauseWaitMaxMs = deps.turnPauseWaitMaxMs ?? 350;
    this.now = deps.now ?? (() => Date.now());
    this.logger = deps.logger ?? createLogger({ name: 'live-call-runner' });

    this.currentState = deps.meeting.state;
    this.currentVersion = deps.meeting.version;
    this.compiledBrief = deps.meeting.compiledBriefJson ?? null;

    this.audioTurnController =
      deps.audioTurnController ??
      new AudioTurnController({
        sink: this.transport.audioOutSink,
        bargeInThresholdMs: deps.bargeInThresholdMs,
        requireTranscriptForBargeIn: deps.requireTranscriptForBargeIn,
        trailingSilenceFrames: deps.trailingSilenceFrames,
        fadeOutMs: deps.fadeOutMs,
        meetingId: this.meeting.id,
        logger: this.logger,
        onBargeIn: async () => {
          await this.handleBargeIn();
        },
      });
  }

  public get state(): MeetingState {
    return this.currentState;
  }

  public get isOwnerPresent(): boolean {
    return this.ownerPresent;
  }

  public get isAgentMuted(): boolean {
    return this.agentMuted;
  }

  public async requestStop(reason = 'manual_leave'): Promise<void> {
    this.audioTurnController.interrupt('manual_leave');
    await this.triggerExit('manual_leave', reason).catch(() => undefined);
    if (this.runCompletionPromise) {
      await this.runCompletionPromise.catch(() => undefined);
    }
  }

  public run(): Promise<LiveCallResult> {
    if (this.runCompletionPromise) {
      return this.runCompletionPromise;
    }
    const promise = this.runInternal().finally(() => {
      if (this.runCompletionPromise === promise) {
        this.runCompletionPromise = null;
      }
    });
    this.runCompletionPromise = promise;
    return promise;
  }

  private async runInternal(): Promise<LiveCallResult> {
    if (!this.meeting.meetUrl) {
      throw new Error(`Meeting ${this.meeting.id} does not have a meetUrl`);
    }

    await this.loadUserAndPersonaContext();

    const exitPromise = new Promise<CallExitReason>((resolve) => {
      this.exitPromiseResolve = resolve;
    });

    const onAudioData = (chunk: Buffer) => {
      if (this.sttConnected && !this.stopping) {
        this.stt.sendAudio(chunk);
      }
    };

    const onFinalUtterance = (utterance: FinalUtteranceEvent) => {
      this.enqueueTurnWork(async () => {
        await this.handleFinalUtterance(utterance);
      });
    };

    const onSttError = (err: Error) => {
      this.logger.warn({ meetingId: this.meeting.id, err: err.message }, 'STT provider error');
      void this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'STT_ERROR',
        message: err.message,
        timestamp: new Date(this.now()).toISOString(),
      });
    };

    const logAsyncHandlerError = (handlerName: string) => (err: unknown) => {
      this.logger.warn(
        {
          meetingId: this.meeting.id,
          handler: handlerName,
          err: err instanceof Error ? err.message : String(err),
        },
        'Unhandled error in LiveCallRunner async event handler',
      );
    };

    const onAdmitted = () => {
      void this.handleAdmitted().catch(logAsyncHandlerError('handleAdmitted'));
    };

    const onLobbyWaiting = () => {
      void this.handleLobbyWaiting().catch(logAsyncHandlerError('handleLobbyWaiting'));
    };

    const onLobbyDenied = (reason?: string) => {
      this.logger.warn({ meetingId: this.meeting.id, reason }, 'Lobby denied');
      void this.triggerExit('lobby_denied', reason ?? 'Host denied request to join').catch(
        logAsyncHandlerError('onLobbyDenied'),
      );
    };

    const onHostEnded = (reason?: string) => {
      this.logger.info({ meetingId: this.meeting.id, reason }, 'Host ended the call');
      void this.triggerExit('host_ended', reason ?? 'Host ended the call').catch(
        logAsyncHandlerError('onHostEnded'),
      );
    };

    const onParticipantJoined = (participant: MeetingParticipant) => {
      void this.handleParticipantJoined(participant).catch(
        logAsyncHandlerError('handleParticipantJoined'),
      );
    };

    const onParticipantLeft = (participant: MeetingParticipant) => {
      void this.handleParticipantLeft(participant).catch(
        logAsyncHandlerError('handleParticipantLeft'),
      );
    };

    const onActiveSpeakerChanged = (participant: MeetingParticipant | null) => {
      if (participant && !participant.isSelf) {
        this.lastActiveSpeaker = participant;
        this.noteRoomActivity();
      }
    };

    const onChatMessage = (msg: MeetChatMessage) => {
      if (msg.isSelf) {
        return;
      }
      this.enqueueTurnWork(async () => {
        await this.handleIncomingChat(msg);
      });
    };

    const onDisconnected = (reason?: string) => {
      if (!this.stopping) {
        this.logger.info({ meetingId: this.meeting.id, reason }, 'Transport disconnected');
        void this.triggerExit('host_ended', reason ?? 'Transport disconnected').catch(
          logAsyncHandlerError('onDisconnected'),
        );
      }
    };

    const onTransportError = (err: Error) => {
      this.logger.error({ meetingId: this.meeting.id, err: err.message }, 'Transport error');
      void this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'TRANSPORT_ERROR',
        message: err.message,
        timestamp: new Date(this.now()).toISOString(),
      });
    };

    this.transport.audioInStream.on('data', onAudioData);
    this.stt.on('final_utterance', onFinalUtterance);
    this.stt.on('error', onSttError);
    this.detachSttBargeIn = this.audioTurnController.attachToSTT(this.stt);

    this.transport.on('admitted', onAdmitted);
    this.transport.on('lobby_waiting', onLobbyWaiting);
    this.transport.on('lobby_denied', onLobbyDenied);
    this.transport.on('host_ended', onHostEnded);
    this.transport.on('participant_joined', onParticipantJoined);
    this.transport.on('participant_left', onParticipantLeft);
    this.transport.on('active_speaker_changed', onActiveSpeakerChanged);
    this.transport.on('chat_message', onChatMessage);
    this.transport.on('disconnected', onDisconnected);
    this.transport.on('error', onTransportError);

    let fatalError: string | undefined;

    try {
      if (this.subscribeCommandsFn) {
        const unsub = await this.subscribeCommandsFn(
          meetingCommandsChannel(this.meeting.id),
          (cmd) => {
            this.handleCommand(cmd);
          },
        );
        this.unsubscribeCommands = unsub;
      }

      this.startHeartbeat();

      await this.transitionState('JOINING');
      await this.transport.join({
        meetUrl: this.meeting.meetUrl,
        delegateEmail: this.delegateEmail,
        joinTimeoutMs: this.joinTimeoutMs,
      });

      const resolvedReason = await exitPromise;
      await this.drainTurnQueueBounded();

      // Finalize post-call / failure state
      if (
        resolvedReason === 'host_ended' ||
        resolvedReason === 'empty_room' ||
        resolvedReason === 'manual_leave' ||
        resolvedReason === 'owner_auto_leave'
      ) {
        await this.finalizeGracefulExit(resolvedReason);
      } else if (resolvedReason === 'lobby_timeout' || resolvedReason === 'lobby_denied') {
        await this.transitionState('FAILED', {
          endedAt: new Date(this.now()),
          lastError:
            resolvedReason === 'lobby_timeout'
              ? 'Timed out waiting in Google Meet lobby'
              : 'Denied entry in Google Meet lobby',
        }).catch((stateErr: unknown) => {
          this.logger.warn(
            {
              meetingId: this.meeting.id,
              err: stateErr instanceof Error ? stateErr.message : String(stateErr),
            },
            'Failed to transition meeting to FAILED after lobby exit',
          );
        });
      }

      return {
        meetingId: this.meeting.id,
        exitReason: resolvedReason,
        finalState: this.currentState,
        introSent: this.introSent,
        transcriptSegmentsCount: this.transcriptSegmentsCount,
        spokenTurnsCount: this.spokenTurnsCount,
      };
    } catch (err) {
      fatalError = err instanceof Error ? err.message : String(err);

      // Clean manual leave triggered while transport.join() was in-flight
      if (this.exitReason === 'manual_leave') {
        await this.drainTurnQueueBounded();
        await this.finalizeGracefulExit('manual_leave');
        return {
          meetingId: this.meeting.id,
          exitReason: 'manual_leave',
          finalState: this.currentState,
          introSent: this.introSent,
          transcriptSegmentsCount: this.transcriptSegmentsCount,
          spokenTurnsCount: this.spokenTurnsCount,
        };
      }

      if ((err instanceof PikapiError && err.code === 'LOBBY_DENIED') || (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'LOBBY_DENIED')) {
        this.logger.warn(
          { meetingId: this.meeting.id, err: fatalError },
          'Denied entry in Google Meet lobby during join',
        );
        await this.transitionState('FAILED', {
          endedAt: new Date(this.now()),
          lastError: 'Denied entry in Google Meet lobby',
        }).catch(() => undefined);
        return {
          meetingId: this.meeting.id,
          exitReason: 'lobby_denied',
          finalState: this.currentState,
          introSent: this.introSent,
          transcriptSegmentsCount: this.transcriptSegmentsCount,
          spokenTurnsCount: this.spokenTurnsCount,
          error: fatalError,
        };
      }

      this.logger.error(
        { meetingId: this.meeting.id, err: fatalError },
        'Fatal error in LiveCallRunner',
      );

      if (err instanceof DelegateAuthRequiredError || (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'NEEDS_AUTH')) {
        await this.transitionState('NEEDS_AUTH', {
          lastError: fatalError,
          endedAt: new Date(this.now()),
        }).catch(() => undefined);
        return {
          meetingId: this.meeting.id,
          exitReason: 'needs_auth',
          finalState: this.currentState,
          introSent: this.introSent,
          transcriptSegmentsCount: this.transcriptSegmentsCount,
          spokenTurnsCount: this.spokenTurnsCount,
          error: fatalError,
        };
      }

      await this.transitionState('FAILED', {
        lastError: fatalError,
        endedAt: new Date(this.now()),
      }).catch(() => undefined);

      return {
        meetingId: this.meeting.id,
        exitReason: 'error',
        finalState: this.currentState,
        introSent: this.introSent,
        transcriptSegmentsCount: this.transcriptSegmentsCount,
        spokenTurnsCount: this.spokenTurnsCount,
        error: fatalError,
      };
    } finally {
      this.stopping = true;
      this.clearAllTimers();
      this.audioTurnController.interrupt('runner_shutdown');

      this.transport.audioInStream.off('data', onAudioData);
      this.stt.off('final_utterance', onFinalUtterance);
      this.stt.off('error', onSttError);
      this.detachSttBargeIn?.();
      this.detachSttBargeIn = null;

      this.transport.off('admitted', onAdmitted);
      this.transport.off('lobby_waiting', onLobbyWaiting);
      this.transport.off('lobby_denied', onLobbyDenied);
      this.transport.off('host_ended', onHostEnded);
      this.transport.off('participant_joined', onParticipantJoined);
      this.transport.off('participant_left', onParticipantLeft);
      this.transport.off('active_speaker_changed', onActiveSpeakerChanged);
      this.transport.off('chat_message', onChatMessage);
      this.transport.off('disconnected', onDisconnected);
      this.transport.off('error', onTransportError);

      if (this.unsubscribeCommands) {
        await Promise.resolve(this.unsubscribeCommands()).catch(() => undefined);
        this.unsubscribeCommands = null;
      }

      await this.transport.mute().catch(() => undefined);
      await this.transport.leave(this.exitReason ?? 'cleanup').catch(() => undefined);
      await this.stt.close().catch(() => undefined);
    }
  }

  private isSharedAccountMode(): boolean {
    return Boolean(
      this.ownerEmail &&
        this.delegateEmail &&
        this.ownerEmail.trim().toLowerCase() === this.delegateEmail.trim().toLowerCase(),
    );
  }

  private async loadUserAndPersonaContext(): Promise<void> {
    if (this.userRepo) {
      const user = await this.userRepo.findById(this.meeting.userId);
      if (user) {
        this.ownerEmail = this.ownerEmail ?? user.email;
        this.delegateEmail = this.delegateEmail ?? user.delegateEmail;
        if (user.displayName && this.ownerName === 'Kunal') {
          this.ownerName = user.displayName;
        }
      }
    }

    if (this.personaRepo) {
      this.persona = await this.personaRepo.findByUserId(this.meeting.userId);
      if (this.persona) {
        this.ownerPresencePolicy = this.persona.ownerPresencePolicy;
      }
    }
  }

  private async handleLobbyWaiting(): Promise<void> {
    if (this.stopping) return;

    await this.transitionState('IN_LOBBY');
    this.clearLobbyTimers();

    this.lobbyWarningTimer = setTimeout(() => {
      this.lobbyWarningTimer = null;
      if (this.stopping || this.currentState !== 'IN_LOBBY') return;
      this.logger.warn(
        { meetingId: this.meeting.id, waitedMs: this.lobbyWarningMs },
        'Still waiting in Google Meet lobby',
      );
      void this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'LOBBY_WAIT_WARNING',
        message: `Waiting in lobby for ${Math.round(this.lobbyWarningMs / 1000)}s`,
        timestamp: new Date(this.now()).toISOString(),
      });
      if (this.onLobbyWarning) {
        void Promise.resolve(
          this.onLobbyWarning({ meetingId: this.meeting.id, waitedMs: this.lobbyWarningMs }),
        ).catch(() => undefined);
      }
    }, this.lobbyWarningMs);
    this.lobbyWarningTimer.unref?.();

    this.lobbyTimeoutTimer = setTimeout(() => {
      this.lobbyTimeoutTimer = null;
      if (this.stopping || this.currentState !== 'IN_LOBBY') return;
      this.logger.warn(
        { meetingId: this.meeting.id, waitedMs: this.lobbyTimeoutMs },
        'Lobby timeout reached; leaving meeting cleanly',
      );
      if (this.onLobbyTimeout) {
        void Promise.resolve(
          this.onLobbyTimeout({ meetingId: this.meeting.id, waitedMs: this.lobbyTimeoutMs }),
        ).catch(() => undefined);
      }
      void this.triggerExit('lobby_timeout', 'Lobby wait timeout exceeded').catch(() => undefined);
    }, this.lobbyTimeoutMs);
    this.lobbyTimeoutTimer.unref?.();
  }

  private async handleAdmitted(): Promise<void> {
    if (this.stopping || this.admittedHandled) return;
    this.admittedHandled = true;
    this.clearLobbyTimers();

    // Enforce muted mic invariant on admission
    await this.transport.mute().catch(() => undefined);
    if (this.stopping) return;

    const participants = await this.transport.getParticipants().catch(() => []);
    if (this.stopping) return;
    const ownerFound = this.detectOwnerInParticipants(participants);

    if (ownerFound) {
      this.ownerPresent = true;
      if (this.ownerPresencePolicy === 'auto_leave') {
        await this.transitionState('SHADOW_NOTETAKER', {
          joinedAt: new Date(this.now()),
        });
        await this.triggerExit('owner_auto_leave', 'Owner present on admission');
        return;
      }
      await this.transitionState('SHADOW_NOTETAKER', {
        joinedAt: new Date(this.now()),
      });
    } else {
      await this.transitionState('ACTIVE_LISTENING', {
        joinedAt: new Date(this.now()),
      });
    }

    if (this.stopping) return;

    // Post single intro announcement on admission (never repeats)
    if (!this.introSent) {
      this.introSent = true;
      try {
        await this.transport.sendChat(buildIntroAnnouncement(this.ownerName));
      } catch (err) {
        this.logger.warn(
          { meetingId: this.meeting.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to post intro announcement in Meet chat',
        );
      }
    }

    if (this.stopping) return;

    // Connect Deepgram STT
    if (!this.sttConnected) {
      try {
        await this.stt.connect();
        if (this.stopping) {
          await this.stt.close().catch(() => undefined);
          return;
        }
        this.sttConnected = true;
      } catch (err) {
        if (this.stopping) {
          return;
        }
        this.logger.error(
          { meetingId: this.meeting.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to connect Deepgram STT',
        );
        await this.emitLiveEvent({
          type: 'bot_error',
          meetingId: this.meeting.id,
          code: 'STT_CONNECT_FAILED',
          message: err instanceof Error ? err.message : String(err),
          timestamp: new Date(this.now()).toISOString(),
        });
      }
    }

    if (this.stopping) return;
    this.evaluateEmptyRoom(participants);
  }

  private async handleParticipantJoined(participant: MeetingParticipant): Promise<void> {
    if (this.stopping) return;

    const participants = await this.transport.getParticipants().catch(() => [participant]);
    const list = participants.length > 0 ? participants : [participant];
    this.evaluateEmptyRoom(list);

    if (!participant.isSelf && this.isOwnerParticipant(participant)) {
      await this.activateOwnerPresence();
    }
  }

  private async handleParticipantLeft(_participant: MeetingParticipant): Promise<void> {
    if (this.stopping) return;

    const participants = await this.transport.getParticipants().catch(() => []);
    this.evaluateEmptyRoom(participants);

    if (this.ownerPresent && !this.detectOwnerInParticipants(participants)) {
      this.ownerPresent = false;
      if (this.currentState === 'SHADOW_NOTETAKER') {
        await this.transitionState('ACTIVE_LISTENING');
      }
    }
  }

  private async activateOwnerPresence(): Promise<void> {
    this.ownerPresent = true;
    this.audioTurnController.interrupt('owner_present');
    await this.transport.mute().catch(() => undefined);

    if (this.ownerPresencePolicy === 'auto_leave') {
      await this.triggerExit('owner_auto_leave', 'Owner joined the meeting');
      return;
    }

    if (this.currentState === 'ACTIVE_LISTENING' || this.currentState === 'SPEAKING') {
      await this.transitionState('SHADOW_NOTETAKER');
    }
  }

  private detectOwnerInParticipants(participants: MeetingParticipant[]): boolean {
    return participants.some((p) => !p.isSelf && this.isOwnerParticipant(p));
  }

  private isOwnerParticipant(participant: MeetingParticipant): boolean {
    if (participant.isSelf) {
      return false;
    }
    // When owner and delegate share the same Google account (single-account / local test mode),
    // do not silence the delegate via owner-presence detection.
    if (this.isSharedAccountMode()) {
      return false;
    }
    if (
      this.delegateEmail &&
      participant.email &&
      participant.email.trim().toLowerCase() === this.delegateEmail.trim().toLowerCase()
    ) {
      return false;
    }
    if (
      this.ownerEmail &&
      participant.email &&
      participant.email.trim().toLowerCase() === this.ownerEmail.trim().toLowerCase()
    ) {
      return true;
    }
    if (
      this.ownerName &&
      participant.name.trim().toLowerCase() === this.ownerName.trim().toLowerCase()
    ) {
      return true;
    }
    return false;
  }

  private noteRoomActivity(): void {
    this.hasSeenOtherParticipant = true;
    if (!this.emptyRoomTimer || this.stopping) {
      return;
    }
    // Active human speech or chat proves the room is not empty even if Meet's DOM
    // participants drawer is closed; reset the empty-room countdown.
    clearTimeout(this.emptyRoomTimer);
    this.emptyRoomTimer = null;
    this.armEmptyRoomTimer();
  }

  private getEffectiveEmptyRoomTimeoutMs(): number {
    if (this.hasSeenOtherParticipant) {
      return this.emptyRoomTimeoutMs;
    }
    if (this.initialEmptyRoomTimeoutMs <= 0) {
      return 0;
    }
    const scheduledStartMs =
      this.meeting.scheduledStart instanceof Date && Number.isFinite(this.meeting.scheduledStart.getTime())
        ? this.meeting.scheduledStart.getTime()
        : 0;
    const preStartLeadMs =
      scheduledStartMs > 0
        ? Math.max(0, Math.min(scheduledStartMs - this.now(), 15 * 60 * 1000))
        : 0;
    return this.initialEmptyRoomTimeoutMs + preStartLeadMs;
  }

  private armEmptyRoomTimer(): void {
    const timeoutMs = this.getEffectiveEmptyRoomTimeoutMs();
    if (this.emptyRoomTimer || this.stopping || timeoutMs <= 0) {
      return;
    }
    this.emptyRoomTimer = setTimeout(() => {
      this.emptyRoomTimer = null;
      if (this.stopping) return;
      this.logger.info(
        {
          meetingId: this.meeting.id,
          timeoutMs,
          hasSeenOtherParticipant: this.hasSeenOtherParticipant,
        },
        'Room remained empty past threshold; leaving call cleanly',
      );
      void this.triggerExit('empty_room', 'Only delegate remained in room').catch(() => undefined);
    }, timeoutMs);
    this.emptyRoomTimer.unref?.();
  }

  private evaluateEmptyRoom(participants: MeetingParticipant[]): void {
    const nonSelfCount = participants.filter((p) => !p.isSelf).length;
    const isAlone = participants.length <= 1 || nonSelfCount === 0;

    if (!isAlone) {
      this.hasSeenOtherParticipant = true;
      if (this.emptyRoomTimer) {
        clearTimeout(this.emptyRoomTimer);
        this.emptyRoomTimer = null;
      }
      return;
    }

    this.armEmptyRoomTimer();
  }

  private isSpeakerAlreadyClaimed(
    candidate: { name: string; email: string | null },
    forSpeakerIndex: number,
  ): boolean {
    const candidateEmail = candidate.email?.trim().toLowerCase() ?? null;
    const candidateName = candidate.name.trim().toLowerCase();
    for (const [idx, claimed] of this.speakerMap.entries()) {
      if (idx === forSpeakerIndex) continue;
      if (candidateEmail && claimed.email?.trim().toLowerCase() === candidateEmail) {
        return true;
      }
      if (candidateName && claimed.name.trim().toLowerCase() === candidateName) {
        return true;
      }
    }
    return false;
  }

  private async resolveSpeaker(
    speakerIndex: number | null,
  ): Promise<{ name: string; email: string | null }> {
    if (speakerIndex !== null) {
      const cached = this.speakerMap.get(speakerIndex);
      if (cached) {
        return cached;
      }
    }

    let candidate = await this.transport.getActiveSpeaker().catch(() => null);
    if (!candidate || candidate.isSelf) {
      candidate = this.lastActiveSpeaker;
    }

    if (!candidate || candidate.isSelf) {
      const participants = await this.transport.getParticipants().catch(() => []);
      const nonSelf = participants.filter((p) => !p.isSelf);
      if (nonSelf.length === 1 && nonSelf[0]) {
        candidate = nonSelf[0];
      }
    }

    if (candidate && !candidate.isSelf) {
      const resolved = {
        name: candidate.name,
        email: candidate.email ?? null,
      };
      if (speakerIndex !== null) {
        if (!this.isSpeakerAlreadyClaimed(resolved, speakerIndex)) {
          this.speakerMap.set(speakerIndex, resolved);
          return resolved;
        }
        return {
          name: `Speaker ${speakerIndex}`,
          email: null,
        };
      }
      return resolved;
    }

    return {
      name: speakerIndex !== null ? `Speaker ${speakerIndex}` : 'Participant',
      email: null,
    };
  }

  private async handleFinalUtterance(utterance: FinalUtteranceEvent): Promise<void> {
    if (this.stopping) return;

    const text = utterance.text.trim();
    if (!text) return;

    this.noteRoomActivity();

    const speaker = await this.resolveSpeaker(utterance.speakerIndex);
    const segment = await this.transcriptRepo.appendSegment({
      meetingId: this.meeting.id,
      speakerName: speaker.name,
      speakerEmail: speaker.email,
      text,
      source: 'audio',
      startedAtMs: utterance.startedAtMs,
      endedAtMs: utterance.endedAtMs,
      isFinal: true,
    });

    this.transcriptSegmentsCount += 1;
    this.pushRecentTurn(speaker.name, text);

    await this.emitLiveEvent({
      type: 'transcript_segment',
      meetingId: this.meeting.id,
      segment: {
        id: segment.id,
        meetingId: segment.meetingId,
        speakerName: segment.speakerName,
        speakerEmail: segment.speakerEmail,
        text: segment.text,
        source: segment.source,
        startedAtMs: segment.startedAtMs,
        endedAtMs: segment.endedAtMs,
        isFinal: segment.isFinal,
        createdAt: segment.createdAt,
      },
      timestamp: new Date(this.now()).toISOString(),
    });

    await this.evaluateAndRespond({
      id: segment.id,
      speakerName: segment.speakerName,
      speakerEmail: segment.speakerEmail,
      text: segment.text,
      source: 'audio',
      isFinal: true,
    });
  }

  private async handleIncomingChat(msg: MeetChatMessage): Promise<void> {
    if (this.stopping) return;
    const text = msg.text.trim();
    if (!text) return;

    this.noteRoomActivity();

    const segment = await this.transcriptRepo.appendSegment({
      meetingId: this.meeting.id,
      speakerName: msg.senderName,
      speakerEmail: msg.senderEmail ?? null,
      text,
      source: 'chat',
      startedAtMs: msg.timestampMs,
      endedAtMs: msg.timestampMs,
      isFinal: true,
    });

    this.transcriptSegmentsCount += 1;
    this.pushRecentTurn(msg.senderName, text);

    await this.emitLiveEvent({
      type: 'transcript_segment',
      meetingId: this.meeting.id,
      segment: {
        id: segment.id,
        meetingId: segment.meetingId,
        speakerName: segment.speakerName,
        speakerEmail: segment.speakerEmail,
        text: segment.text,
        source: segment.source,
        startedAtMs: segment.startedAtMs,
        endedAtMs: segment.endedAtMs,
        isFinal: segment.isFinal,
        createdAt: segment.createdAt,
      },
      timestamp: new Date(this.now()).toISOString(),
    });

    await this.evaluateAndRespond({
      id: segment.id,
      speakerName: segment.speakerName,
      speakerEmail: segment.speakerEmail,
      text: segment.text,
      source: 'chat',
      isFinal: true,
    });
  }

  private async evaluateAndRespond(segment: {
    id: string;
    speakerName: string;
    speakerEmail: string | null;
    text: string;
    source: 'audio' | 'chat';
    isFinal: boolean;
  }): Promise<void> {
    if (this.stopping || this.ownerPresent || this.agentMuted) {
      return;
    }

    if (this.personaRepo) {
      const latestPersona = await this.personaRepo
        .findByUserId(this.meeting.userId)
        .catch(() => undefined);
      if (latestPersona !== undefined) {
        this.persona = latestPersona;
        if (latestPersona) {
          this.ownerPresencePolicy = latestPersona.ownerPresencePolicy;
        }
      }
    }

    const handle = await this.turnOrchestrator.handleTurnStream({
      meetingId: this.meeting.id,
      userId: this.meeting.userId,
      segment,
      recentTurns: [...this.recentTurns],
      ownerPresent: this.ownerPresent,
      agentMuted: this.agentMuted,
      delegateEmail: this.isSharedAccountMode() ? null : this.delegateEmail,
      persona: this.persona ?? { ownerName: this.ownerName },
      compiledBrief: this.compiledBrief,
    });

    this.logger.info(
      {
        meetingId: this.meeting.id,
        action: handle.action,
        tier: handle.tier,
        channel: handle.channel,
        addressed: handle.clefDecision?.addressed ?? null,
        confidence: handle.clefDecision?.confidence ?? null,
        preFilterReason: handle.preFilterReason ?? null,
      },
      'Live turn evaluated',
    );

    if (handle.action === 'silent') {
      const completion = await handle.completion;
      await this.emitTurnEventFromCompletion(completion);
      return;
    }

    if (handle.channel === 'meet_chat' || handle.action === 'chat') {
      const sentences: string[] = [];
      for await (const sentence of handle.sentences) {
        sentences.push(sentence);
      }
      const completion = await handle.completion;
      if (!this.stopping && !this.ownerPresent && !this.agentMuted && sentences.length > 0) {
        await this.transport.sendChat(sentences.join(' '));
      }
      await this.emitTurnEventFromCompletion(completion);
      return;
    }

    // Voice output (action === 'speak' or 'defer' with voice channel)
    await this.waitForTurnPause();
    if (this.stopping || this.ownerPresent || this.agentMuted) {
      for await (const _s of handle.sentences) {
        // drain
      }
      await handle.completion;
      return;
    }

    await this.transitionState('SPEAKING');
    let interrupted = false;
    let skippedAfterUnmute = false;

    try {
      await this.transport.unmute();
      if (this.stopping || this.ownerPresent || this.agentMuted) {
        skippedAfterUnmute = true;
        handle.abort?.();
        await handle.sentences.return?.(undefined).catch(() => undefined);
        void handle.completion.catch(() => null);
        return;
      }
      this.activeTurnAbort = handle.abort ?? null;
      const playbackResult = await this.audioTurnController.playTurn(this.tts, handle.sentences, {
        meetingId: this.meeting.id,
        voiceId: this.persona?.voiceId ?? undefined,
      });
      interrupted = playbackResult.interrupted;
      this.spokenTurnsCount += 1;
      this.logger.info(
        {
          meetingId: this.meeting.id,
          framesPlayed: playbackResult.framesPlayed,
          interrupted,
        },
        'Finished spoken agent turn',
      );
    } catch (err) {
      handle.abort?.();
      await handle.sentences.return?.(undefined).catch(() => undefined);
      void handle.completion.catch(() => null);
      throw err;
    } finally {
      this.activeTurnAbort = null;
      await this.transport.mute().catch(() => undefined);
      if (!this.stopping && this.currentState === 'SPEAKING') {
        const nextState = this.ownerPresent ? 'SHADOW_NOTETAKER' : 'ACTIVE_LISTENING';
        await this.transitionState(nextState).catch(() => undefined);
      }
    }

    if (skippedAfterUnmute) {
      return;
    }

    let completion;
    if (interrupted) {
      // Abort upstream LLM stream and close generator so LiveTurnOrchestrator runs its
      // finally block immediately and persists spokenText / agent_turns.
      handle.abort?.();
      await handle.sentences.return?.(undefined).catch(() => undefined);
      let timeoutTimer: NodeJS.Timeout | undefined;
      try {
        completion = await Promise.race([
          handle.completion.catch(() => null),
          new Promise<null>((resolve) => {
            timeoutTimer = setTimeout(() => resolve(null), 1500);
            timeoutTimer.unref?.();
          }),
        ]);
      } finally {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
      }
    } else {
      completion = await handle.completion;
    }

    if (completion) {
      if (interrupted && completion.turnId && this.agentTurnRepo) {
        await this.agentTurnRepo.updateStatus(completion.turnId, 'interrupted_barge_in');
        completion.status = 'interrupted_barge_in';
      }
      this.logger.info(
        {
          meetingId: this.meeting.id,
          turnId: completion.turnId,
          status: completion.status,
          spokenText: completion.spokenText,
        },
        'Completed spoken agent turn record',
      );
      await this.emitTurnEventFromCompletion(completion);
    }
  }

  private async emitTurnEventFromCompletion(completion: {
    turnId: string | null;
    clefDecision: NonNullable<unknown> | null;
    tier: 'tier1_grounded_fact' | 'tier2_commitment_or_approval' | 'tier3_unknown_or_restricted' | 'whisper';
    channel: 'voice' | 'meet_chat' | 'silent';
    spokenText: string | null;
    citedChunkIds: string[];
    status: AgentTurnStatus;
  }): Promise<void> {
    if (!completion.turnId) return;
    await this.emitLiveEvent({
      type: 'agent_turn',
      meetingId: this.meeting.id,
      turn: {
        id: completion.turnId,
        meetingId: this.meeting.id,
        triggerSegmentId: null,
        clefDecisionJson: completion.clefDecision as never,
        tier: completion.tier,
        channel: completion.channel,
        spokenText: completion.spokenText,
        citedChunkIds: completion.citedChunkIds,
        status: completion.status,
        userCorrection: null,
        correctedAt: null,
        createdAt: new Date(this.now()),
      },
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  private handleCommand(command: BotCommand): void {
    if (command.meetingId !== this.meeting.id || this.stopping) {
      return;
    }

    switch (command.type) {
      case 'mute': {
        this.agentMuted = true;
        this.audioTurnController.interrupt('kill_switch_mute');
        void this.transport.mute().catch(() => undefined);
        void this.publishHeartbeat();
        break;
      }

      case 'unmute': {
        this.agentMuted = false;
        void this.publishHeartbeat();
        break;
      }

      case 'leave': {
        this.audioTurnController.interrupt('manual_leave');
        void this.triggerExit('manual_leave', command.reason ?? 'Owner requested leave').catch(
          () => undefined,
        );
        break;
      }

      case 'whisper': {
        this.enqueueTurnWork(async () => {
          await this.executeWhisper(command.text, command.channel);
        });
        break;
      }

      case 'approve_tier2': {
        this.enqueueTurnWork(async () => {
          await this.executeApproveTier2(command.turnId, command.replyText);
        });
        break;
      }

      case 'deny_tier2': {
        this.enqueueTurnWork(async () => {
          if (this.agentTurnRepo) {
            await this.agentTurnRepo.updateStatus(command.turnId, 'cancelled');
          }
        });
        break;
      }

      default:
        break;
    }
  }

  private async executeWhisper(text: string, channel: 'voice' | 'meet_chat'): Promise<void> {
    if (this.stopping || this.agentMuted) {
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) return;

    if (channel === 'meet_chat') {
      await this.transport.sendChat(trimmed);
      const turn = this.agentTurnRepo
        ? await this.agentTurnRepo.create({
            meetingId: this.meeting.id,
            tier: 'whisper',
            channel: 'meet_chat',
            spokenText: trimmed,
            status: 'posted_chat',
          })
        : { id: randomUUID(), createdAt: new Date(this.now()) };

      await this.emitLiveEvent({
        type: 'agent_turn',
        meetingId: this.meeting.id,
        turn: {
          id: turn.id,
          meetingId: this.meeting.id,
          triggerSegmentId: null,
          clefDecisionJson: null,
          tier: 'whisper',
          channel: 'meet_chat',
          spokenText: trimmed,
          citedChunkIds: [],
          status: 'posted_chat',
          userCorrection: null,
          correctedAt: null,
          createdAt: turn.createdAt,
        },
        timestamp: new Date(this.now()).toISOString(),
      });
      return;
    }

    await this.waitForTurnPause();
    if (this.stopping || this.agentMuted) {
      return;
    }

    const turn = this.agentTurnRepo
      ? await this.agentTurnRepo.create({
          meetingId: this.meeting.id,
          tier: 'whisper',
          channel: 'voice',
          spokenText: trimmed,
          status: 'pending',
        })
      : { id: randomUUID(), createdAt: new Date(this.now()) };

    let result: { interrupted: boolean; framesPlayed: number };
    try {
      result = await this.speakText(trimmed, turn.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error({ meetingId: this.meeting.id, turnId: turn.id, err: msg }, 'Whisper speech failed');
      if (this.agentTurnRepo) {
        await this.agentTurnRepo.updateStatus(turn.id, 'failed').catch(() => undefined);
      }
      await this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'WHISPER_SPEECH_FAILED',
        message: msg,
        timestamp: new Date(this.now()).toISOString(),
      });
      return;
    }

    const finalStatus: AgentTurnStatus = result.interrupted ? 'interrupted_barge_in' : 'spoken';

    if (this.agentTurnRepo) {
      await this.agentTurnRepo.updateStatus(turn.id, finalStatus);
    }

    await this.emitLiveEvent({
      type: 'agent_turn',
      meetingId: this.meeting.id,
      turn: {
        id: turn.id,
        meetingId: this.meeting.id,
        triggerSegmentId: null,
        clefDecisionJson: null,
        tier: 'whisper',
        channel: 'voice',
        spokenText: trimmed,
        citedChunkIds: [],
        status: finalStatus,
        userCorrection: null,
        correctedAt: null,
        createdAt: turn.createdAt,
      },
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  private async executeApproveTier2(turnId: string, replyText: string): Promise<void> {
    if (this.stopping || this.agentMuted) {
      return;
    }

    const trimmed = replyText.trim();
    if (!trimmed) return;

    await this.waitForTurnPause();
    if (this.stopping || this.agentMuted) {
      return;
    }

    let result: { interrupted: boolean; framesPlayed: number };
    try {
      result = await this.speakText(trimmed, turnId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { meetingId: this.meeting.id, turnId, err: msg },
        'Approved Tier-2 speech failed',
      );
      if (this.agentTurnRepo) {
        await this.agentTurnRepo.updateStatus(turnId, 'failed').catch(() => undefined);
      }
      await this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'TIER2_SPEECH_FAILED',
        message: msg,
        timestamp: new Date(this.now()).toISOString(),
      });
      return;
    }

    const finalStatus: AgentTurnStatus = result.interrupted ? 'interrupted_barge_in' : 'spoken';

    if (this.agentTurnRepo) {
      await this.agentTurnRepo.updateStatus(turnId, finalStatus, trimmed);
    }

    await this.emitLiveEvent({
      type: 'agent_turn',
      meetingId: this.meeting.id,
      turn: {
        id: turnId,
        meetingId: this.meeting.id,
        triggerSegmentId: null,
        clefDecisionJson: null,
        tier: 'tier2_commitment_or_approval',
        channel: 'voice',
        spokenText: trimmed,
        citedChunkIds: [],
        status: finalStatus,
        userCorrection: null,
        correctedAt: null,
        createdAt: new Date(this.now()),
      },
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  private async speakText(
    text: string,
    turnId: string,
  ): Promise<{ interrupted: boolean; framesPlayed: number }> {
    async function* singleChunk(): AsyncGenerator<string, void, undefined> {
      yield text;
    }

    this.activeSpeakingTurnId = turnId;
    if (canTransition(this.currentState, 'SPEAKING')) {
      await this.transitionState('SPEAKING');
    }

    let interrupted = false;
    let framesPlayed = 0;

    try {
      await this.transport.unmute();
      if (this.stopping || this.agentMuted) {
        return { interrupted: true, framesPlayed: 0 };
      }
      const res = await this.audioTurnController.playTurn(this.tts, singleChunk(), {
        turnId,
        meetingId: this.meeting.id,
        voiceId: this.persona?.voiceId ?? undefined,
      });
      interrupted = res.interrupted;
      framesPlayed = res.framesPlayed;
      this.spokenTurnsCount += 1;
    } finally {
      this.activeSpeakingTurnId = null;
      await this.transport.mute().catch(() => undefined);
      if (!this.stopping && this.currentState === 'SPEAKING') {
        const nextState = this.ownerPresent ? 'SHADOW_NOTETAKER' : 'ACTIVE_LISTENING';
        await this.transitionState(nextState).catch(() => undefined);
      }
    }

    return { interrupted, framesPlayed };
  }

  private async handleBargeIn(): Promise<void> {
    this.activeTurnAbort?.();
    await this.transport.mute().catch(() => undefined);
    if (this.activeSpeakingTurnId && this.agentTurnRepo) {
      await this.agentTurnRepo
        .updateStatus(this.activeSpeakingTurnId, 'interrupted_barge_in')
        .catch(() => undefined);
    }
    if (!this.stopping && this.currentState === 'SPEAKING') {
      const nextState = this.ownerPresent ? 'SHADOW_NOTETAKER' : 'ACTIVE_LISTENING';
      await this.transitionState(nextState).catch(() => undefined);
    }
  }

  private async waitForTurnPause(): Promise<void> {
    const deadline = this.now() + this.turnPauseWaitMaxMs;
    while (
      this.audioTurnController.isHumanSpeechActive &&
      !this.stopping &&
      !this.agentMuted &&
      this.now() < deadline
    ) {
      await new Promise((r) => {
        const t = setTimeout(r, 40);
        t.unref?.();
      });
    }
  }

  private enqueueTurnWork(task: () => Promise<void>): void {
    this.turnQueue = this.turnQueue.then(task).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { meetingId: this.meeting.id, err: message },
        'Error in live turn queue task',
      );
      void this.emitLiveEvent({
        type: 'bot_error',
        meetingId: this.meeting.id,
        code: 'LIVE_TURN_ERROR',
        message,
        timestamp: new Date(this.now()).toISOString(),
      });
    });
  }

  private async drainTurnQueueBounded(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.turnQueue.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.logger.warn(
              { meetingId: this.meeting.id, timeoutMs: DEFAULT_TURN_DRAIN_TIMEOUT_MS },
              'Timed out draining live turn queue on call exit; proceeding with finalization',
            );
            resolve();
          }, DEFAULT_TURN_DRAIN_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async finalizeGracefulExit(reason: CallExitReason): Promise<void> {
    if (canTransition(this.currentState, 'POST_PROCESSING')) {
      await this.transitionState('POST_PROCESSING', {
        endedAt: new Date(this.now()),
      });
      if (this.enqueuePostCall) {
        const payload = {
          meetingId: this.meeting.id,
          userId: this.meeting.userId,
        };
        try {
          await this.enqueuePostCall(payload);
        } catch (firstErr) {
          this.logger.warn(
            {
              meetingId: this.meeting.id,
              err: firstErr instanceof Error ? firstErr.message : String(firstErr),
            },
            'Failed to enqueue post-call synthesis job; retrying once',
          );
          try {
            await this.enqueuePostCall(payload);
          } catch (retryErr) {
            this.logger.error(
              {
                meetingId: this.meeting.id,
                err: retryErr instanceof Error ? retryErr.message : String(retryErr),
              },
              'Failed to enqueue post-call synthesis job after retry',
            );
          }
        }
      }
      return;
    }

    if (canTransition(this.currentState, 'FAILED')) {
      await this.transitionState('FAILED', {
        endedAt: new Date(this.now()),
        lastError: `Call exited before admission (${reason})`,
      }).catch(() => undefined);
    }
  }

  private pushRecentTurn(speakerName: string, text: string): void {
    this.recentTurns.push({ speakerName, text });
    if (this.recentTurns.length > 10) {
      this.recentTurns.shift();
    }
  }

  private isOptimisticLockConflict(err: unknown): boolean {
    if (err instanceof OptimisticLockError) {
      return true;
    }
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === 'OPTIMISTIC_LOCK_CONFLICT'
    );
  }

  private transitionState(
    toState: MeetingState,
    extra?: { lastError?: string | null; joinedAt?: Date | null; endedAt?: Date | null },
  ): Promise<void> {
    const next = this.stateTransitionChain.then(
      () => this.transitionStateInternal(toState, extra),
      () => this.transitionStateInternal(toState, extra),
    );
    this.stateTransitionChain = next.catch(() => undefined);
    return next;
  }

  private async transitionStateInternal(
    toState: MeetingState,
    extra?: { lastError?: string | null; joinedAt?: Date | null; endedAt?: Date | null },
  ): Promise<void> {
    for (let attempt = 0; attempt <= MAX_STATE_TRANSITION_RETRIES; attempt++) {
      if (this.currentState === toState) {
        return;
      }

      if (!canTransition(this.currentState, toState)) {
        this.logger.warn(
          { meetingId: this.meeting.id, fromState: this.currentState, toState },
          'Ignoring disallowed state transition',
        );
        return;
      }

      const fromState = this.currentState;
      try {
        const updated = await this.meetingRepo.transitionState({
          id: this.meeting.id,
          expectedVersion: this.currentVersion,
          fromState,
          toState,
          ...extra,
        });
        this.currentState = updated.state;
        this.currentVersion = updated.version;

        await this.emitLiveEvent({
          type: 'state_changed',
          meetingId: this.meeting.id,
          fromState,
          toState,
          version: updated.version,
          timestamp: new Date(this.now()).toISOString(),
        });
        return;
      } catch (err) {
        if (!this.isOptimisticLockConflict(err) || attempt === MAX_STATE_TRANSITION_RETRIES) {
          throw err;
        }

        const fresh = await this.meetingRepo.findById(this.meeting.id);
        if (!fresh) {
          this.logger.warn(
            { meetingId: this.meeting.id, toState },
            'Meeting row disappeared during optimistic lock retry',
          );
          return;
        }

        this.logger.info(
          {
            meetingId: this.meeting.id,
            previousState: this.currentState,
            previousVersion: this.currentVersion,
            freshState: fresh.state,
            freshVersion: fresh.version,
            toState,
            attempt: attempt + 1,
          },
          'Recovering from meeting optimistic lock conflict',
        );
        this.currentState = fresh.state;
        this.currentVersion = fresh.version;

        if (fresh.state === toState) {
          return;
        }
      }
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0) {
      return;
    }
    void this.publishHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      void this.publishHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private async publishHeartbeat(): Promise<void> {
    if (this.stopping) return;
    await this.emitLiveEvent({
      type: 'bot_heartbeat',
      meetingId: this.meeting.id,
      workerId: this.workerId,
      state: this.currentState,
      ownerPresent: this.ownerPresent,
      muted: this.agentMuted,
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  private async emitLiveEvent(event: LiveMeetingEvent): Promise<void> {
    if (!this.publishEventFn) return;
    try {
      await this.publishEventFn(meetingEventsChannel(this.meeting.id), event);
    } catch (err) {
      this.logger.warn(
        {
          meetingId: this.meeting.id,
          type: event.type,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to publish live meeting event',
      );
    }
  }

  private async triggerExit(reason: CallExitReason, message?: string): Promise<void> {
    if (this.exitReason !== null) {
      return;
    }
    this.exitReason = reason;
    this.stopping = true;
    this.clearAllTimers();
    this.audioTurnController.interrupt(reason);

    await this.transport.mute().catch(() => undefined);
    await this.transport.leave(message ?? reason).catch(() => undefined);

    if (this.exitPromiseResolve) {
      const resolve = this.exitPromiseResolve;
      this.exitPromiseResolve = null;
      resolve(reason);
    }
  }

  private clearLobbyTimers(): void {
    if (this.lobbyWarningTimer) {
      clearTimeout(this.lobbyWarningTimer);
      this.lobbyWarningTimer = null;
    }
    if (this.lobbyTimeoutTimer) {
      clearTimeout(this.lobbyTimeoutTimer);
      this.lobbyTimeoutTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearLobbyTimers();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.emptyRoomTimer) {
      clearTimeout(this.emptyRoomTimer);
      this.emptyRoomTimer = null;
    }
  }
}
