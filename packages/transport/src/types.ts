import type { Readable } from 'node:stream';

/**
 * Compatible with @pikapi/voice's AudioPlaybackSink interface.
 */
export interface AudioPlaybackSink {
  writeFrame(frame: Buffer): void | Promise<void>;
  flush(): void | Promise<void>;
}

export interface MeetingParticipant {
  id?: string;
  name: string;
  email?: string;
  isSpeaking: boolean;
  isSelf: boolean;
}

export interface MeetChatMessage {
  id?: string;
  senderName: string;
  senderEmail?: string;
  text: string;
  timestampMs: number;
  isSelf?: boolean;
}

export interface JoinMeetingOptions {
  meetUrl: string;
  displayName?: string;
  delegateEmail?: string;
  joinTimeoutMs?: number;
  enableAudioOnlyMode?: boolean;
  userDataDir?: string;
  headless?: boolean;
}

export interface MeetingTransportEventMap {
  admitted: [];
  lobby_waiting: [];
  lobby_denied: [reason?: string];
  host_ended: [reason?: string];
  participant_joined: [participant: MeetingParticipant];
  participant_left: [participant: MeetingParticipant];
  active_speaker_changed: [participant: MeetingParticipant | null];
  chat_message: [message: MeetChatMessage];
  disconnected: [reason?: string];
  error: [error: Error];
}

export interface MeetingTransport {
  readonly audioInStream: Readable;
  readonly audioOutSink: AudioPlaybackSink;

  join(options: JoinMeetingOptions): Promise<void>;
  leave(reason?: string): Promise<void>;
  mute(): Promise<void>;
  unmute(): Promise<void>;
  isMuted(): boolean;
  sendChat(message: string): Promise<void>;
  getParticipants(): Promise<MeetingParticipant[]>;
  getActiveSpeaker(): Promise<MeetingParticipant | null>;

  on<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this;
  once<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this;
  off<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this;
}
