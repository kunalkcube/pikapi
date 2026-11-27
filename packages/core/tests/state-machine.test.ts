import { describe, expect, it } from 'vitest';
import {
  InvalidStateTransitionError,
  MEETING_STATES,
  MEETING_STATE_TRANSITIONS,
  assertTransition,
  canTransition,
  getAllowedTransitions,
  transitionMeetingState,
  type MeetingState,
} from '../src/index.js';

describe('Meeting State Machine', () => {
  it('exhaustively validates all 11x11 state transition pairs', () => {
    for (const from of MEETING_STATES) {
      const expectedAllowed = new Set<MeetingState>(MEETING_STATE_TRANSITIONS[from]);
      expect(getAllowedTransitions(from)).toEqual(MEETING_STATE_TRANSITIONS[from]);

      for (const to of MEETING_STATES) {
        if (expectedAllowed.has(to)) {
          expect(canTransition(from, to)).toBe(true);
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          expect(canTransition(from, to)).toBe(false);
          expect(() => assertTransition(from, to)).toThrowError(InvalidStateTransitionError);
          try {
            assertTransition(from, to);
          } catch (err) {
            expect(err).toBeInstanceOf(InvalidStateTransitionError);
            const transitionErr = err as InvalidStateTransitionError;
            expect(transitionErr.fromState).toBe(from);
            expect(transitionErr.toState).toBe(to);
            expect(transitionErr.allowedTransitions).toEqual(MEETING_STATE_TRANSITIONS[from]);
          }
        }
      }
    }
  });

  it('rejects self-transitions for every state', () => {
    for (const state of MEETING_STATES) {
      expect(canTransition(state, state)).toBe(false);
      expect(() => assertTransition(state, state)).toThrowError(InvalidStateTransitionError);
    }
  });

  it('handles unknown runtime states safely without throwing TypeError', () => {
    const unknownState = 'UNKNOWN_STATE' as MeetingState;
    expect(getAllowedTransitions(unknownState)).toEqual([]);
    expect(canTransition(unknownState, 'SCHEDULED')).toBe(false);
    expect(() => assertTransition(unknownState, 'SCHEDULED')).toThrowError(
      InvalidStateTransitionError,
    );
  });

  it('treats READY as a terminal state', () => {
    expect(getAllowedTransitions('READY')).toEqual([]);
    for (const target of MEETING_STATES) {
      expect(canTransition('READY', target)).toBe(false);
    }
  });

  it('transitions meeting object immutably along valid happy path', () => {
    const initial = { id: 'm-1', state: 'SCHEDULED' as MeetingState, version: 1 };
    const preparing = transitionMeetingState(initial, 'PREPARING');
    expect(preparing.state).toBe('PREPARING');
    expect(initial.state).toBe('SCHEDULED');

    const joining = transitionMeetingState(preparing, 'JOINING');
    const lobby = transitionMeetingState(joining, 'IN_LOBBY');
    const listening = transitionMeetingState(lobby, 'ACTIVE_LISTENING');
    const speaking = transitionMeetingState(listening, 'SPEAKING');
    const backToListening = transitionMeetingState(speaking, 'ACTIVE_LISTENING');
    const shadow = transitionMeetingState(backToListening, 'SHADOW_NOTETAKER');
    const post = transitionMeetingState(shadow, 'POST_PROCESSING');
    const ready = transitionMeetingState(post, 'READY');
    expect(ready.state).toBe('READY');
  });

  it('throws InvalidStateTransitionError from transitionMeetingState on invalid target', () => {
    const meeting = { id: 'm-2', state: 'SCHEDULED' as MeetingState };
    expect(() => transitionMeetingState(meeting, 'SPEAKING')).toThrowError(
      InvalidStateTransitionError,
    );
  });
});
