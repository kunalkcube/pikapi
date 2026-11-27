import { z } from 'zod';
import { InvalidStateTransitionError } from './errors.js';

export const MEETING_STATES = [
  'SCHEDULED',
  'PREPARING',
  'JOINING',
  'IN_LOBBY',
  'ACTIVE_LISTENING',
  'SPEAKING',
  'SHADOW_NOTETAKER',
  'POST_PROCESSING',
  'READY',
  'FAILED',
  'NEEDS_AUTH',
] as const;

export const MeetingStateSchema = z.enum(MEETING_STATES);
export type MeetingState = z.infer<typeof MeetingStateSchema>;

export const MEETING_STATE_TRANSITIONS: Readonly<Record<MeetingState, readonly MeetingState[]>> = {
  SCHEDULED: ['PREPARING', 'JOINING', 'FAILED', 'NEEDS_AUTH'],
  PREPARING: ['JOINING', 'FAILED', 'NEEDS_AUTH'],
  JOINING: ['IN_LOBBY', 'ACTIVE_LISTENING', 'SHADOW_NOTETAKER', 'FAILED', 'NEEDS_AUTH'],
  IN_LOBBY: ['ACTIVE_LISTENING', 'SHADOW_NOTETAKER', 'POST_PROCESSING', 'FAILED', 'NEEDS_AUTH'],
  ACTIVE_LISTENING: ['SPEAKING', 'SHADOW_NOTETAKER', 'POST_PROCESSING', 'FAILED'],
  SPEAKING: ['ACTIVE_LISTENING', 'SHADOW_NOTETAKER', 'POST_PROCESSING', 'FAILED'],
  SHADOW_NOTETAKER: ['ACTIVE_LISTENING', 'POST_PROCESSING', 'FAILED'],
  POST_PROCESSING: ['READY', 'FAILED'],
  READY: [],
  FAILED: ['SCHEDULED', 'PREPARING', 'JOINING', 'POST_PROCESSING', 'NEEDS_AUTH'],
  NEEDS_AUTH: ['SCHEDULED', 'PREPARING', 'JOINING', 'FAILED'],
} as const;

export function getAllowedTransitions(state: MeetingState): readonly MeetingState[] {
  return Object.prototype.hasOwnProperty.call(MEETING_STATE_TRANSITIONS, state)
    ? MEETING_STATE_TRANSITIONS[state]
    : [];
}

export function canTransition(from: MeetingState, to: MeetingState): boolean {
  return getAllowedTransitions(from).includes(to);
}

export function assertTransition(from: MeetingState, to: MeetingState): void {
  const allowed = getAllowedTransitions(from);
  if (!allowed.includes(to)) {
    throw new InvalidStateTransitionError(from, to, allowed);
  }
}

export function transitionMeetingState<T extends { state: MeetingState }>(
  meeting: T,
  to: MeetingState,
): T {
  assertTransition(meeting.state, to);
  return {
    ...meeting,
    state: to,
  };
}
