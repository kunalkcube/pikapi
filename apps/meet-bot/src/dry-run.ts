import { createLogger, type Logger } from '@pikapi/core';
import { SelfHostedChromiumTransport, type MeetingTransport } from '@pikapi/transport';

export const DEFAULT_DRY_RUN_STAY_MS = 15_000;

export interface RunDryRunMeetCheckOptions {
  meetUrl: string;
  meetingId?: string;
  delegateEmail?: string;
  displayName?: string;
  leaveAfterMs?: number;
  sendTestChat?: boolean;
  testChatMessage?: string;
  transport?: MeetingTransport;
  userDataDir?: string;
  executablePath?: string;
  logger?: Logger;
}

export interface DryRunMeetReport {
  ok: boolean;
  meetUrl: string;
  meetingId?: string;
  joined: boolean;
  admitted: boolean;
  lobbyWaiting: boolean;
  lobbyDenied: boolean;
  chatPosted: boolean;
  audioInBytes: number;
  participantsCount: number;
  durationMs: number;
  error?: string;
}

export async function runDryRunMeetCheck(
  options: RunDryRunMeetCheckOptions,
): Promise<DryRunMeetReport> {
  const logger = options.logger ?? createLogger({ name: 'meet-dry-run' });
  const startedAt = Date.now();
  const stayMs = options.leaveAfterMs ?? DEFAULT_DRY_RUN_STAY_MS;
  const displayName = options.displayName ?? 'Pikapi AI Delegate';
  const transport =
    options.transport ??
    new SelfHostedChromiumTransport({
      userDataDir: options.userDataDir,
      delegateEmail: options.delegateEmail,
      displayName,
      executablePath: options.executablePath,
      logger,
    });

  let joined = false;
  let admitted = false;
  let lobbyWaiting = false;
  let lobbyDenied = false;
  let chatPosted = false;
  let chatAttempted = false;
  let audioInBytes = 0;
  let participantsCount = 0;
  let error: string | undefined;

  let wakeStayWait: (() => void) | null = null;

  const trySendTestChat = async (): Promise<void> => {
    if (!options.sendTestChat || chatAttempted || !admitted) {
      return;
    }
    chatAttempted = true;
    const msg =
      options.testChatMessage ??
      'Pikapi dry-run connectivity check: audio capture and chat routing verified.';
    await transport.sendChat(msg);
    chatPosted = true;
  };

  const pendingChat: { promise: Promise<void> | null } = { promise: null };

  const onAudio = (buf: Buffer) => {
    audioInBytes += buf.length;
  };
  const onAdmitted = () => {
    admitted = true;
    if (joined && options.sendTestChat && !chatAttempted) {
      pendingChat.promise = trySendTestChat().catch((err) => {
        logger.warn(
          { meetUrl: options.meetUrl, err: err instanceof Error ? err.message : String(err) },
          'Dry-run test chat after admission failed',
        );
      });
    }
  };
  const onLobbyWaiting = () => {
    lobbyWaiting = true;
  };
  const onLobbyDenied = (reason?: string) => {
    lobbyDenied = true;
    if (!error) {
      error = reason ?? 'Host denied request to join meeting';
    }
    wakeStayWait?.();
  };

  transport.audioInStream.on('data', onAudio);
  transport.on('admitted', onAdmitted);
  transport.on('lobby_waiting', onLobbyWaiting);
  transport.on('lobby_denied', onLobbyDenied);

  try {
    await transport.join({
      meetUrl: options.meetUrl,
      delegateEmail: options.delegateEmail,
      displayName,
    });
    joined = true;

    if (admitted && options.sendTestChat && !chatAttempted) {
      await trySendTestChat();
    }

    if (!lobbyDenied && stayMs > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          wakeStayWait = null;
          resolve();
        };
        wakeStayWait = finish;
        const t = setTimeout(finish, stayMs);
        t.unref?.();
      });
    }

    if (pendingChat.promise) {
      await pendingChat.promise;
    }

    const participants = await transport.getParticipants().catch(() => []);
    participantsCount = participants.length;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    logger.warn({ meetUrl: options.meetUrl, err: error }, 'Dry-run Meet check failed');
  } finally {
    wakeStayWait = null;
    transport.audioInStream.off('data', onAudio);
    transport.off('admitted', onAdmitted);
    transport.off('lobby_waiting', onLobbyWaiting);
    transport.off('lobby_denied', onLobbyDenied);
    await transport.leave('dry_run_complete').catch(() => undefined);
  }

  const report: DryRunMeetReport = {
    ok: joined && !lobbyDenied && error === undefined,
    meetUrl: options.meetUrl,
    ...(options.meetingId ? { meetingId: options.meetingId } : {}),
    joined,
    admitted,
    lobbyWaiting,
    lobbyDenied,
    chatPosted,
    audioInBytes,
    participantsCount,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(error ? { error } : {}),
  };

  if (report.ok) {
    logger.info(
      {
        meetUrl: report.meetUrl,
        admitted: report.admitted,
        lobbyWaiting: report.lobbyWaiting,
        chatPosted: report.chatPosted,
        audioInBytes: report.audioInBytes,
        participantsCount: report.participantsCount,
        durationMs: report.durationMs,
      },
      report.admitted
        ? 'Dry-run Meet check passed (admitted to call)'
        : report.lobbyWaiting
          ? 'Dry-run Meet check passed (reached lobby waiting room)'
          : 'Dry-run Meet check passed',
    );
  } else {
    logger.warn(
      {
        meetUrl: report.meetUrl,
        joined: report.joined,
        admitted: report.admitted,
        lobbyWaiting: report.lobbyWaiting,
        lobbyDenied: report.lobbyDenied,
        durationMs: report.durationMs,
        error: report.error,
      },
      'Dry-run Meet check completed with failure',
    );
  }

  return report;
}
