import { describe, expect, it, vi } from 'vitest';
import {
  MEET_SELECTORS,
  MEET_SELECTORS_VERSION,
  chunkChatMessage,
  detectMicMutedFromAttributes,
  hasGoogleMeetSpeakingRingColor,
  sanitizeChatMessageText,
  resolveFirstMatchingSelector,
  type LocatorLike,
  type PageLike,
} from '../src/index.js';

function makeMockPage(entries: Record<string, { count: number; visible?: boolean; throws?: boolean }>): PageLike {
  return {
    locator(selector: string): LocatorLike {
      const entry = entries[selector];
      return {
        count: async () => {
          if (entry?.throws) throw new Error('DOM detached');
          return entry?.count ?? 0;
        },
        first() {
          return {
            count: async () => entry?.count ?? 0,
            isVisible: async () => entry?.visible ?? true,
            first() {
              return this;
            },
          };
        },
      };
    },
  };
}

describe('Meet Selectors & Chat Chunking', () => {
  it('resolves primary selector first and falls back cleanly when primary is missing or hidden', async () => {
    const primary = MEET_SELECTORS.joinNowButton.candidates[0].selector;
    const second = MEET_SELECTORS.joinNowButton.candidates[1].selector;
    const third = MEET_SELECTORS.joinNowButton.candidates[2].selector;

    const debugSpy = vi.fn();
    const fakeLogger = {
      debug: debugSpy,
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: () => fakeLogger,
    } as unknown as Parameters<typeof resolveFirstMatchingSelector>[2] extends { logger?: infer L }
      ? L
      : never;

    // 1. Primary matches
    const page1 = makeMockPage({ [primary]: { count: 1, visible: true } });
    const res1 = await resolveFirstMatchingSelector(page1, MEET_SELECTORS.joinNowButton, {
      logger: fakeLogger,
    });
    expect(res1?.fallbackIndex).toBe(0);
    expect(res1?.version).toBe(MEET_SELECTORS_VERSION);
    expect(res1?.selector).toBe(primary);

    // 2. Primary throws, second is hidden, third is visible -> matches index 2
    const page2 = makeMockPage({
      [primary]: { count: 1, throws: true },
      [second]: { count: 1, visible: false },
      [third]: { count: 1, visible: true },
    });
    const res2 = await resolveFirstMatchingSelector(page2, MEET_SELECTORS.joinNowButton, {
      logger: fakeLogger,
    });
    expect(res2?.fallbackIndex).toBe(2);
    expect(res2?.selector).toBe(third);
    expect(debugSpy).toHaveBeenCalled();

    // 3. None match -> returns null
    const page3 = makeMockPage({});
    const res3 = await resolveFirstMatchingSelector(page3, MEET_SELECTORS.joinNowButton, {
      logger: fakeLogger,
    });
    expect(res3).toBeNull();
  });

  it('detects mic muted state accurately from Meet DOM attributes', () => {
    expect(detectMicMutedFromAttributes({ dataIsMuted: 'true' })).toBe(true);
    expect(detectMicMutedFromAttributes({ dataIsMuted: 'false' })).toBe(false);
    expect(
      detectMicMutedFromAttributes({ ariaLabel: 'Turn on microphone (Ctrl + D)' }),
    ).toBe(true);
    expect(
      detectMicMutedFromAttributes({ ariaLabel: 'Turn off microphone (Ctrl + D)' }),
    ).toBe(false);
    expect(detectMicMutedFromAttributes({ ariaPressed: 'true' })).toBe(true);
    expect(detectMicMutedFromAttributes({})).toBeNull();
  });

  it('chunks chat messages over 500 chars cleanly on sentence and word boundaries', () => {
    expect(chunkChatMessage('   ')).toEqual([]);
    expect(chunkChatMessage('Short message')).toEqual(['Short message']);

    const sentence1 = 'Kunal completed the auth refactor yesterday and merged all integration tests cleanly into main.';
    const sentence2 = 'The staging deployment verified zero regressions on OAuth refresh tokens and database migrations.';
    const sentence3 = 'Next up today is reviewing the voice pipeline barge-in latency metrics with the platform team.';
    const sentence4 = 'Documentation links: https://docs.company.com/auth-refactor and https://docs.company.com/voice-pipeline-guide.';
    const sentence5 = 'Please ping Kunal directly after standup if you need any extra rollout flags toggled in production environments.';
    const sentence6 = 'Everything else on the sprint board remains completely green with zero active blockers reported so far.';
    const longMessage = [sentence1, sentence2, sentence3, sentence4, sentence5, sentence6].join(' ');

    const chunks = chunkChatMessage(longMessage, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(chunks.join(' ').replace(/\s+/g, ' ').trim()).toBe(
      longMessage.replace(/\s+/g, ' ').trim(),
    );
    // First chunk should end on a sentence boundary
    expect(chunks[0]!.endsWith('.')).toBe(true);

    // Unbroken token > maxLen still safely caps at maxLen without infinite loop
    const unbroken = 'x'.repeat(1205);
    const hardChunks = chunkChatMessage(unbroken, 500);
    expect(hardChunks.map((c) => c.length)).toEqual([500, 500, 205]);
  });

  it('detects Google Meet blue speaking ring colors and avoids matching neutral/transparent borders', () => {
    expect(hasGoogleMeetSpeakingRingColor('0px 0px 0px 3px rgb(26, 115, 232)')).toBe(true);
    expect(hasGoogleMeetSpeakingRingColor('rgb(138, 180, 248)')).toBe(true);
    expect(hasGoogleMeetSpeakingRingColor('rgba(102, 157, 246, 0.9)')).toBe(true);
    // Neutral white/gray/black/transparent/red borders must NOT trigger false positives
    expect(hasGoogleMeetSpeakingRingColor('rgb(255, 255, 255)')).toBe(false);
    expect(hasGoogleMeetSpeakingRingColor('rgb(60, 64, 67)')).toBe(false);
    expect(hasGoogleMeetSpeakingRingColor('rgba(26, 115, 232, 0)')).toBe(false);
    expect(hasGoogleMeetSpeakingRingColor('rgb(234, 67, 53)')).toBe(false);
    expect(hasGoogleMeetSpeakingRingColor('none')).toBe(false);
    expect(MEET_SELECTORS.activeSpeakerIndicator.candidates.at(-1)?.selector).not.toBe('.IisKdb');
  });

  it('sanitizes Meet chat UI chrome without stripping legitimate English words like mood or reply', () => {
    expect(
      sanitizeChatMessageText(
        'Great mood today, please reply by Friday! keep_off push_pin Hover over a message to pin it',
      ),
    ).toBe('Great mood today, please reply by Friday!');

    expect(
      sanitizeChatMessageText('Can you reply to the mood board thread? more_vert add_reaction Send a reaction'),
    ).toBe('Can you reply to the mood board thread?');

    const endedSelector = MEET_SELECTORS.callEndedIndicator.candidates[0].selector;
    expect(endedSelector).toContain('Someone removed you');
    expect(endedSelector).toContain('This call has ended');
    expect(endedSelector).toContain('Your host ended the meeting');
  });
});
