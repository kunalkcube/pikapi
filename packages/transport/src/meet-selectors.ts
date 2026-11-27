import { createLogger, type Logger } from '@pikapi/core';

export const MEET_SELECTORS_VERSION = '2026.11-meet-v1';

export type SelectorStrategy =
  | 'aria_label'
  | 'role_name'
  | 'data_attr'
  | 'text_match'
  | 'css_fallback';

export interface SelectorCandidate {
  strategy: SelectorStrategy;
  selector: string;
  description?: string;
}

export interface SelectorGroup {
  name: string;
  candidates: readonly SelectorCandidate[];
}

export interface LocatorLike {
  count(): Promise<number>;
  isVisible?(): Promise<boolean>;
  isDisabled?(): Promise<boolean>;
  inputValue?(options?: { timeout?: number }): Promise<string>;
  first(): LocatorLike;
  nth?(index: number): LocatorLike;
  click?(options?: { timeout?: number }): Promise<void>;
  fill?(value: string, options?: { timeout?: number }): Promise<void>;
  press?(key: string): Promise<void>;
  textContent?(options?: { timeout?: number }): Promise<string | null>;
  innerText?(options?: { timeout?: number }): Promise<string>;
  getAttribute?(name: string, options?: { timeout?: number }): Promise<string | null>;
  locator?(selector: string): LocatorLike;
}

export interface PageLike {
  locator(selector: string): LocatorLike;
}

export interface ResolvedSelector {
  group: string;
  version: string;
  strategy: SelectorStrategy;
  selector: string;
  fallbackIndex: number;
  locator: LocatorLike;
}

export interface ResolveSelectorOptions {
  requireVisible?: boolean;
  logger?: Logger;
}

export const MEET_SELECTORS = {
  preJoinDismissDialog: {
    name: 'preJoinDismissDialog',
    candidates: [
      {
        strategy: 'text_match',
        selector: 'button:has-text("Continue without microphone and camera")',
        description: 'Dismiss permission warning dialog when media devices are unavailable',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Continue without camera")',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Continue without microphone")',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Got it")',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Dismiss")',
      },
    ],
  },

  preJoinGuestNameInput: {
    name: 'preJoinGuestNameInput',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'input[aria-label*="Enter your name" i]',
        description: 'Guest display name input (Enter your name)',
      },
      {
        strategy: 'aria_label',
        selector: 'input[placeholder*="Enter your name" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'input[aria-label*="Your name" i]',
        description: 'Guest display name input (Your name)',
      },
      {
        strategy: 'aria_label',
        selector: 'input[placeholder*="Your name" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'input[type="text"][autocomplete="name"]',
      },
    ],
  },

  preJoinAuthRequired: {
    name: 'preJoinAuthRequired',
    candidates: [
      {
        strategy: 'text_match',
        selector:
          ':text-matches("You can\'t join this video call|You need to sign in|Sign in to join|Asking to join isn\'t allowed|You must sign in to join", "i")',
        description: 'Meet explicit sign-in or access restriction notice',
      },
    ],
  },

  preJoinSignInPrompt: {
    name: 'preJoinSignInPrompt',
    candidates: [
      {
        strategy: 'text_match',
        selector: 'button:has-text("Sign in"), a:has-text("Sign in")',
        description: 'Generic Sign in prompt when join controls are unavailable',
      },
    ],
  },

  preJoinMicToggle: {
    name: 'preJoinMicToggle',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="microphone" i]',
        description: 'Pre-join microphone toggle button via ARIA label',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"][aria-label*="microphone" i]',
        description: 'Pre-join microphone toggle role=button',
      },
      {
        strategy: 'data_attr',
        selector: '[data-is-muted][aria-label*="mic" i]',
        description: 'Pre-join mic button with data-is-muted',
      },
      {
        strategy: 'css_fallback',
        selector: 'div[jsname="BOHaEe"]',
        description: 'Meet legacy mic toggle jsname',
      },
    ],
  },

  preJoinCameraToggle: {
    name: 'preJoinCameraToggle',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="camera" i]',
        description: 'Pre-join camera toggle button via ARIA label',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"][aria-label*="camera" i]',
        description: 'Pre-join camera toggle role=button',
      },
      {
        strategy: 'data_attr',
        selector: '[data-is-muted][aria-label*="video" i]',
        description: 'Pre-join video toggle with data-is-muted',
      },
      {
        strategy: 'css_fallback',
        selector: 'div[jsname="R3GXJb"]',
        description: 'Meet legacy camera toggle jsname',
      },
    ],
  },

  moreOptionsMenu: {
    name: 'moreOptionsMenu',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="More options" i]',
        description: 'More options toolbar button',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"][aria-label*="More options" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Settings" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[jsname="NakZHc"]',
      },
    ],
  },

  audioOnlyOption: {
    name: 'audioOnlyOption',
    candidates: [
      {
        strategy: 'aria_label',
        selector: '[role="menuitem"][aria-label*="Audio only" i]',
      },
      {
        strategy: 'text_match',
        selector: '[role="menuitem"]:has-text("Audio only")',
      },
      {
        strategy: 'text_match',
        selector: '[role="option"]:has-text("Audio only")',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Audio only"), label:has-text("Audio only")',
      },
      {
        strategy: 'text_match',
        selector: '[role="menuitem"]:has-text("Low bandwidth"), [role="option"]:has-text("Low bandwidth")',
      },
    ],
  },

  joinNowButton: {
    name: 'joinNowButton',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Join now" i]',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Join now")',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Switch here")',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"]:has-text("Join now")',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[jsname="Qx7uuf"]',
      },
    ],
  },

  askToJoinButton: {
    name: 'askToJoinButton',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Ask to join" i]',
      },
      {
        strategy: 'text_match',
        selector: 'button:has-text("Ask to join")',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"]:has-text("Ask to join")',
      },
    ],
  },

  lobbyWaitingIndicator: {
    name: 'lobbyWaitingIndicator',
    candidates: [
      {
        strategy: 'text_match',
        selector:
          ':text-matches("Please wait until a meeting host brings you into the call|Asking to be let in|Someone will let you in soon|wait for someone to let you in|waiting for the host|bring you into the call", "i")',
      },
      {
        strategy: 'aria_label',
        selector:
          '[role="status"]:has-text("let you in"), [aria-live]:has-text("let you in"), [role="status"]:has-text("host brings you"), [aria-live]:has-text("host brings you")',
      },
      {
        strategy: 'css_fallback',
        selector: '[data-lobby-state="waiting"]',
      },
    ],
  },

  joinProblemIndicator: {
    name: 'joinProblemIndicator',
    candidates: [
      {
        strategy: 'text_match',
        selector:
          ':text-matches("encountered a problem with joining|couldn\x27t join this video call|unable to join this video call", "i")',
      },
    ],
  },

  lobbyDeniedIndicator: {
    name: 'lobbyDeniedIndicator',
    candidates: [
      {
        strategy: 'text_match',
        selector: ':text-matches("You can\'t join this call|denied your request|Someone in the call denied", "i")',
      },
      {
        strategy: 'aria_label',
        selector: '[role="alert"]:has-text("can\'t join")',
      },
      {
        strategy: 'css_fallback',
        selector: '[data-lobby-state="denied"]',
      },
    ],
  },

  callEndedIndicator: {
    name: 'callEndedIndicator',
    candidates: [
      {
        strategy: 'text_match',
        selector:
          ':text-matches("You left the meeting|You\'ve left the call|The call ended|This call has ended|The meeting has ended|Meeting ended|Your host ended the meeting|Return to home screen|You\'ve been removed|Someone removed you|You were removed", "i")',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Return to home screen" i]',
      },
      {
        strategy: 'css_fallback',
        selector: '[data-call-ended="true"]',
      },
    ],
  },

  inCallMicButton: {
    name: 'inCallMicButton',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Turn off microphone" i], button[aria-label*="Turn on microphone" i]',
      },
      {
        strategy: 'data_attr',
        selector: 'button[data-is-muted][aria-label*="microphone" i]',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"][aria-label*="microphone" i]',
      },
      {
        strategy: 'css_fallback',
        selector: '[data-is-muted][jsname="BOHaEe"]',
      },
    ],
  },

  leaveCallButton: {
    name: 'leaveCallButton',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Leave call" i]',
      },
      {
        strategy: 'role_name',
        selector: '[role="button"][aria-label*="Leave call" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[jsname="CQylAd"]',
      },
    ],
  },

  participantsToggle: {
    name: 'participantsToggle',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Show everyone" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="People" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Participants" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[data-tab-id="1"]',
      },
    ],
  },

  participantRows: {
    name: 'participantRows',
    candidates: [
      {
        strategy: 'role_name',
        selector: '[role="list"][aria-label*="Participants" i] [role="listitem"]',
      },
      {
        strategy: 'data_attr',
        selector: '[role="listitem"][data-participant-id]',
      },
      {
        strategy: 'data_attr',
        selector: '[data-participant-id]',
      },
      {
        strategy: 'css_fallback',
        selector: '[role="listitem"]',
      },
    ],
  },

  participantName: {
    name: 'participantName',
    candidates: [
      {
        strategy: 'data_attr',
        selector: '[data-self-name]',
      },
      {
        strategy: 'css_fallback',
        selector: '.zWGUib',
      },
      {
        strategy: 'css_fallback',
        selector: 'span[jsslot]',
      },
    ],
  },

  participantEmailTooltip: {
    name: 'participantEmailTooltip',
    candidates: [
      {
        strategy: 'data_attr',
        selector: '[data-hovercard-id]',
      },
      {
        strategy: 'data_attr',
        selector: '[data-email]',
      },
      {
        strategy: 'css_fallback',
        selector: '[title*="@"]',
      },
    ],
  },

  activeSpeakerIndicator: {
    name: 'activeSpeakerIndicator',
    candidates: [
      {
        strategy: 'data_attr',
        selector: '[data-speaking="true"], [data-is-speaking="true"]',
      },
      {
        strategy: 'aria_label',
        selector: '[aria-label*="speaking" i], [aria-label*="talking" i]',
      },
      {
        strategy: 'css_fallback',
        selector: '.IisKdb.gjg47c, .IisKdb[class*="speaking" i]',
      },
    ],
  },

  chatToggle: {
    name: 'chatToggle',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Chat with everyone" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="In-call messages" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Chat" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[data-tab-id="2"]',
      },
    ],
  },

  chatMessageList: {
    name: 'chatMessageList',
    candidates: [
      {
        strategy: 'data_attr',
        selector: '[aria-live="polite"] [data-message-id]',
      },
      {
        strategy: 'data_attr',
        selector: '[data-message-text], [data-message-id]',
      },
      {
        strategy: 'css_fallback',
        selector: '.GDhqjd',
      },
    ],
  },

  chatTextarea: {
    name: 'chatTextarea',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'textarea[aria-label*="Send a message" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'textarea[placeholder*="Send a message" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'textarea[aria-label*="message" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'textarea[placeholder*="message" i]',
      },
      {
        strategy: 'role_name',
        selector: '[role="textbox"][aria-label*="message" i]',
      },
      {
        strategy: 'css_fallback',
        selector: 'textarea[name="chatTextInput"]',
      },
    ],
  },

  chatSendButton: {
    name: 'chatSendButton',
    candidates: [
      {
        strategy: 'aria_label',
        selector: 'button[aria-label*="Send a message" i]',
      },
      {
        strategy: 'aria_label',
        selector: 'button[aria-label="Send"]',
      },
      {
        strategy: 'css_fallback',
        selector: 'button[jsname="SoqoBf"]',
      },
    ],
  },
} as const satisfies Record<string, SelectorGroup>;

export type MeetSelectorGroupName = keyof typeof MEET_SELECTORS;

const defaultLogger = createLogger({ name: 'meet-selectors' });

export async function resolveFirstMatchingSelector(
  pageLike: PageLike,
  selectorGroup: SelectorGroup,
  options: ResolveSelectorOptions = {},
): Promise<ResolvedSelector | null> {
  const requireVisible = options.requireVisible ?? true;
  const logger = options.logger ?? defaultLogger;

  for (let index = 0; index < selectorGroup.candidates.length; index++) {
    const candidate = selectorGroup.candidates[index];
    if (!candidate) continue;

    try {
      const locator = pageLike.locator(candidate.selector);
      const count = await locator.count();
      if (count <= 0) {
        continue;
      }

      const first = locator.first();
      if (requireVisible && typeof first.isVisible === 'function') {
        const visible = await first.isVisible();
        if (!visible) {
          continue;
        }
      }

      logger.debug(
        {
          version: MEET_SELECTORS_VERSION,
          group: selectorGroup.name,
          strategy: candidate.strategy,
          selector: candidate.selector,
          fallbackIndex: index,
        },
        index === 0 ? 'Matched primary Meet selector' : 'Matched fallback Meet selector',
      );

      return {
        group: selectorGroup.name,
        version: MEET_SELECTORS_VERSION,
        strategy: candidate.strategy,
        selector: candidate.selector,
        fallbackIndex: index,
        locator: first,
      };
    } catch (err) {
      logger.debug(
        {
          version: MEET_SELECTORS_VERSION,
          group: selectorGroup.name,
          selector: candidate.selector,
          fallbackIndex: index,
          err: err instanceof Error ? err.message : String(err),
        },
        'Selector candidate evaluation threw; trying next fallback',
      );
    }
  }

  return null;
}

export interface MicAttributeSnapshot {
  dataIsMuted?: string | null;
  ariaLabel?: string | null;
  ariaPressed?: string | null;
}

/**
 * Determines whether Google Meet mic button is currently muted from DOM attributes.
 * Returns null if state cannot be inferred.
 */
export function detectMicMutedFromAttributes(attrs: MicAttributeSnapshot): boolean | null {
  if (attrs.dataIsMuted === 'true') return true;
  if (attrs.dataIsMuted === 'false') return false;

  const label = attrs.ariaLabel?.toLowerCase() ?? '';
  if (label.includes('turn on microphone') || label.includes('unmute')) {
    return true;
  }
  if (label.includes('turn off microphone') || label.includes('mute microphone')) {
    return false;
  }

  if (attrs.ariaPressed === 'true') return true;
  if (attrs.ariaPressed === 'false') return false;

  return null;
}

export interface SanitizedChatSender {
  name: string;
  isYouMarker: boolean;
}

const MEET_CHAT_CHROME_PATTERNS: readonly RegExp[] = [
  /Hover over a message to pin it[\s\S]*$/gi,
  /(?:keep_off|push_pin|keep(?:\s*keep)*)\s*(?:Pin|Unpin)\s+message\b[\s\S]*$/gi,
  /\b(?:Pin|Unpin)\s+message\s*$/gi,
  /\b(?:keep_off|push_pin|more_vert|add_reaction|keepkeep)\b/gi,
  /\b(?:Send a reaction|Reply to message|Message actions|More actions)\b/gi,
];

const NUMERIC_OR_TIMESTAMP_ONLY_PATTERN = /^[\d\s:.,/-]+(?:\s*(?:AM|PM))?$/i;
const TRAILING_TIMESTAMP_PATTERN = /\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\s*$/i;
const LEADING_TIMESTAMP_PATTERN = /^\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\s+/i;

/**
 * Strips Google Meet tooltip / pin-button / Material icon UI chrome from scraped chat message text
 * while preserving legitimate user prose.
 */
export function sanitizeChatMessageText(raw: string): string {
  let cleaned = raw.replace(/\r\n/g, '\n').replace(/\u200b/g, '');
  for (const pattern of MEET_CHAT_CHROME_PATTERNS) {
    cleaned = cleaned.replace(pattern, ' ');
  }
  cleaned = cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return cleaned;
}

/**
 * Cleans a Google Meet chat sender label, detecting "You" / "(You)" markers and rejecting
 * numeric/timestamp artifacts (such as "498817:23:43" or "17:23") that Meet occasionally
 * places in adjacent header nodes.
 */
export function sanitizeChatSenderName(raw: string | null | undefined): SanitizedChatSender {
  if (!raw) {
    return { name: 'Participant', isYouMarker: false };
  }

  let cleaned = raw.replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return { name: 'Participant', isYouMarker: false };
  }

  const exactYou = /^you$/i.test(cleaned);
  const parenYou = /\(\s*you\s*\)/i.test(cleaned);
  const isYouMarker = exactYou || parenYou;

  cleaned = cleaned
    .replace(/\s*\(\s*you\s*\)\s*/gi, ' ')
    .replace(/\b(?:keep_off|push_pin|more_vert|mic_off)\b/gi, ' ')
    .replace(TRAILING_TIMESTAMP_PATTERN, '')
    .replace(LEADING_TIMESTAMP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (exactYou || (isYouMarker && !cleaned)) {
    return { name: 'You', isYouMarker: true };
  }

  if (
    !cleaned ||
    NUMERIC_OR_TIMESTAMP_ONLY_PATTERN.test(cleaned) ||
    !/\p{L}/u.test(cleaned)
  ) {
    return { name: 'Participant', isYouMarker };
  }

  return { name: cleaned, isYouMarker };
}

export function normalizeChatTextForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Splits a chat message into chunks of at most `maxLen` characters,
 * preferring sentence boundaries, then word boundaries, and never dropping content.
 */
export function chunkChatMessage(text: string, maxLen = 500): string[] {
  if (maxLen <= 0 || !Number.isFinite(maxLen)) {
    throw new RangeError(`maxLen must be a positive finite number, got ${maxLen}`);
  }

  const normalized = text.trim();
  if (normalized.length === 0) {
    return [];
  }
  if (normalized.length <= maxLen) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > maxLen) {
    const window = remaining.slice(0, maxLen + 1);

    // 1. Prefer sentence boundary (. ! ? followed by whitespace or newline)
    let splitIdx = -1;
    const sentenceMatchPattern = /[.!?](?=\s)|\n/g;
    let match: RegExpExecArray | null;
    while ((match = sentenceMatchPattern.exec(window)) !== null) {
      const endPos = match[0] === '\n' ? match.index : match.index + 1;
      if (endPos > 0 && endPos <= maxLen) {
        splitIdx = endPos;
      }
    }

    // Require sentence split to make reasonable forward progress (>= 35% of maxLen)
    if (splitIdx >= Math.floor(maxLen * 0.35)) {
      const chunk = remaining.slice(0, splitIdx).trim();
      if (chunk.length > 0) chunks.push(chunk);
      remaining = remaining.slice(splitIdx).trimStart();
      continue;
    }

    // 2. Fallback to word boundary (whitespace) within [1..maxLen]
    let wordSplitIdx = -1;
    for (let i = maxLen; i > 0; i--) {
      if (/\s/.test(remaining[i]!)) {
        wordSplitIdx = i;
        break;
      }
    }

    if (wordSplitIdx > 0) {
      const chunk = remaining.slice(0, wordSplitIdx).trim();
      if (chunk.length > 0) chunks.push(chunk);
      remaining = remaining.slice(wordSplitIdx).trimStart();
      continue;
    }

    // 3. Hard split only if a single unbroken token exceeds maxLen
    chunks.push(remaining.slice(0, maxLen));
    remaining = remaining.slice(maxLen).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Detects Google Meet active-speaker highlight ring colors (Google Blue / Cyan shades
 * like rgb(26, 115, 232), rgb(138, 180, 248), rgb(102, 157, 246)) from CSS border,
 * outline, or box-shadow strings as a DOM-drift-resilient fallback when obfuscated
 * Meet class names change.
 */
export function hasGoogleMeetSpeakingRingColor(cssColorOrShadow: string | null | undefined): boolean {
  if (!cssColorOrShadow) return false;
  const re = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cssColorOrShadow)) !== null) {
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    const a = match[4] !== undefined ? Number(match[4]) : 1;
    if (!Number.isFinite(a) || a < 0.25) continue;
    // Google Meet speaking ring is distinctly blue-dominant (not neutral gray/white)
    if (b >= 180 && b - r >= 45 && g >= 90) {
      return true;
    }
  }
  return false;
}
