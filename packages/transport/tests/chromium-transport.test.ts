import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_ONLY_CHROMIUM_FLAGS,
  DELEGATE_IGNORE_DEFAULT_ARGS,
  DelegateAuthRequiredError,
  MEET_SELECTORS,
  PulseAudioBridge,
  SelfHostedChromiumTransport,
  isUnauthenticatedMeetMarketingUrl,
  launchDelegateBrowserContext,
  type BrowserContextLike,
  type BrowserPageLike,
  type LaunchPersistentBrowserOptions,
  type LocatorLike,
  type MeetChatMessage,
  type MeetingParticipant,
  type SpawnedProcessLike,
} from '../src/index.js';

function createMockPulseAudio(): { bridge: PulseAudioBridge; stopSpy: ReturnType<typeof vi.fn> } {
  const proc = new EventEmitter() as SpawnedProcessLike;
  proc.pid = 9999;
  proc.exitCode = null;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {
    proc.exitCode = 0;
    proc.emit('exit', 0, 'SIGTERM');
    return true;
  };

  const bridge = new PulseAudioBridge({
    spawnFn: () => proc,
    fsImpl: {
      existsSync: () => true,
      mkdirSync: () => undefined,
      createWriteStream: () => new PassThrough(),
    },
  });
  const stopSpy = vi.spyOn(bridge, 'stop');
  return { bridge, stopSpy };
}

interface MockPageState {
  url: string;
  preJoinMicMuted: boolean;
  preJoinCamOff: boolean;
  inCallMicMuted: boolean;
  inLobby: boolean;
  lobbyDenied: boolean;
  inCall: boolean;
  callEnded: boolean;
  participants: MeetingParticipant[];
  chatMessages: Array<{ id?: string; senderName: string; text: string }>;
  sentChats: string[];
  clickedSelectors: string[];
  closed: boolean;
}

function createMockMeetPage(initial?: Partial<MockPageState>): {
  page: BrowserPageLike;
  state: MockPageState;
} {
  const state: MockPageState = {
    url: 'https://meet.google.com/abc-defg-hij',
    preJoinMicMuted: false,
    preJoinCamOff: false,
    inCallMicMuted: true,
    inLobby: false,
    lobbyDenied: false,
    inCall: false,
    callEnded: false,
    participants: [],
    chatMessages: [],
    sentChats: [],
    clickedSelectors: [],
    closed: false,
    ...initial,
  };

  const makeLocator = (selector: string): LocatorLike => {
    const isPreMic = MEET_SELECTORS.preJoinMicToggle.candidates.some((c) => c.selector === selector);
    const isPreCam = MEET_SELECTORS.preJoinCameraToggle.candidates.some((c) => c.selector === selector);
    const isJoinNow = MEET_SELECTORS.joinNowButton.candidates.some((c) => c.selector === selector);
    const isAskJoin = MEET_SELECTORS.askToJoinButton.candidates.some((c) => c.selector === selector);
    const isLobbyWait = MEET_SELECTORS.lobbyWaitingIndicator.candidates.some(
      (c) => c.selector === selector,
    );
    const isLobbyDenied = MEET_SELECTORS.lobbyDeniedIndicator.candidates.some(
      (c) => c.selector === selector,
    );
    const isCallEnded = MEET_SELECTORS.callEndedIndicator.candidates.some(
      (c) => c.selector === selector,
    );
    const isInCallMic = MEET_SELECTORS.inCallMicButton.candidates.some((c) => c.selector === selector);
    const isLeave = MEET_SELECTORS.leaveCallButton.candidates.some((c) => c.selector === selector);
    const isChatText = MEET_SELECTORS.chatTextarea.candidates.some((c) => c.selector === selector);
    const isChatSend = MEET_SELECTORS.chatSendButton.candidates.some((c) => c.selector === selector);
    const isMoreMenu = MEET_SELECTORS.moreOptionsMenu.candidates.some((c) => c.selector === selector);
    const isAudioOnly = MEET_SELECTORS.audioOnlyOption.candidates.some((c) => c.selector === selector);

    const isVisibleMatch = () => {
      if (state.callEnded && isCallEnded) return true;
      if (state.lobbyDenied && isLobbyDenied) return true;
      if (!state.inCall && !state.callEnded) {
        if (isPreMic || isPreCam || isMoreMenu || isAudioOnly) return true;
        if (!state.inLobby && (isJoinNow || isAskJoin)) return true;
        if (state.inLobby && isLobbyWait) return true;
      }
      if (state.inCall && !state.callEnded) {
        if (isInCallMic || isLeave || isChatText || isChatSend) return true;
      }
      return false;
    };

    const loc: LocatorLike = {
      count: async () => (isVisibleMatch() ? 1 : 0),
      isVisible: async () => isVisibleMatch(),
      first: () => loc,
      getAttribute: async (name: string) => {
        if (isPreMic && name === 'data-is-muted') return String(state.preJoinMicMuted);
        if (isPreCam && name === 'data-is-muted') return String(state.preJoinCamOff);
        if (isInCallMic && name === 'data-is-muted') return String(state.inCallMicMuted);
        return null;
      },
      click: async () => {
        state.clickedSelectors.push(selector);
        if (isPreMic) state.preJoinMicMuted = !state.preJoinMicMuted;
        if (isPreCam) state.preJoinCamOff = !state.preJoinCamOff;
        if (isInCallMic) state.inCallMicMuted = !state.inCallMicMuted;
        if (isJoinNow) {
          state.inCall = true;
        }
        if (isAskJoin) {
          state.inLobby = true;
        }
        if (isLeave) {
          state.inCall = false;
          state.callEnded = true;
        }
        if (isChatSend && pendingDraft) {
          state.sentChats.push(pendingDraft);
          state.chatMessages.push({
            id: `chat-${state.chatMessages.length + 1}`,
            senderName: 'Kunal AI',
            text: pendingDraft,
          });
          pendingDraft = '';
        }
      },
      fill: async (val: string) => {
        pendingDraft = val;
      },
      press: async (key: string) => {
        if (key === 'Enter' && pendingDraft) {
          state.sentChats.push(pendingDraft);
          pendingDraft = '';
        }
      },
    };
    return loc;
  };

  let pendingDraft = '';

  const page: BrowserPageLike = {
    url: () => state.url,
    goto: async () => undefined,
    addInitScript: async () => undefined,
    locator: makeLocator,
    evaluate: (async (_fn: unknown, arg?: unknown) => {
      if (arg && typeof arg === 'object' && 'delegateEmail' in arg) {
        return state.participants;
      }
      return state.chatMessages;
    }) as NonNullable<BrowserPageLike['evaluate']>,
    isClosed: () => state.closed,
    close: async () => {
      state.closed = true;
    },
  };

  return { page, state };
}

describe('launchDelegateBrowserContext & URL helpers', () => {
  it('detects unauthenticated Google Meet marketing URLs without misclassifying signed-in Meet URLs', () => {
    expect(isUnauthenticatedMeetMarketingUrl('https://workspace.google.com/products/meet/')).toBe(
      true,
    );
    expect(isUnauthenticatedMeetMarketingUrl('https://apps.google.com/meet/')).toBe(true);
    expect(isUnauthenticatedMeetMarketingUrl('https://meet.google.com/about/')).toBe(true);

    expect(isUnauthenticatedMeetMarketingUrl('https://meet.google.com/')).toBe(false);
    expect(isUnauthenticatedMeetMarketingUrl('https://meet.google.com/landing')).toBe(false);
    expect(isUnauthenticatedMeetMarketingUrl('https://meet.google.com/zdx-gfqm-jyu')).toBe(false);
    expect(isUnauthenticatedMeetMarketingUrl('not-a-url')).toBe(false);
  });

  it('launches headed Chromium on ephemeral Xvfb with SwiftShader ignored and WebGL/3D disabled', async () => {
    let capturedDir = '';
    let capturedOpts: Record<string, unknown> = {};
    const xvfbStop = vi.fn(async () => undefined);
    const pageClose = vi.fn(async () => undefined);
    const rawClose = vi.fn(async () => undefined);

    const mockPage: BrowserPageLike = {
      url: () => 'https://meet.google.com/',
      goto: async () => undefined,
      locator: () => ({
        count: async () => 0,
        first() {
          return this;
        },
      }),
      isClosed: () => false,
      close: pageClose,
    };

    const ctx = await launchDelegateBrowserContext(
      {
        userDataDir: '/tmp/pikapi-nonexistent-profile',
        headless: true,
        args: [...AUDIO_ONLY_CHROMIUM_FLAGS, '--headless=new'],
        env: { PULSE_SINK: 'meet_out_sink', UNDEF_VAR: undefined },
        executablePath: '/usr/bin/chromium',
      },
      {
        startXvfb: async () => ({ display: ':92', stop: xvfbStop }),
        launchPersistentContext: async (dir, opts) => {
          capturedDir = dir;
          capturedOpts = opts ?? {};
          return {
            pages: () => [mockPage],
            newPage: async () => mockPage,
            close: rawClose,
          };
        },
      },
    );

    expect(capturedDir).toBe('/tmp/pikapi-nonexistent-profile');
    expect(capturedOpts['headless']).toBe(false);
    expect((capturedOpts['env'] as Record<string, string>)['DISPLAY']).toBe(':92');
    expect((capturedOpts['env'] as Record<string, string>)['PULSE_SINK']).toBe('meet_out_sink');

    const ignoreDefaultArgs = capturedOpts['ignoreDefaultArgs'] as string[];
    expect(ignoreDefaultArgs).toEqual(expect.arrayContaining([...DELEGATE_IGNORE_DEFAULT_ARGS]));
    expect(ignoreDefaultArgs).toContain('--enable-unsafe-swiftshader');
    expect(ignoreDefaultArgs).toContain('--mute-audio');
    expect(ignoreDefaultArgs).toContain('--enable-automation');

    const args = capturedOpts['args'] as string[];
    expect(args).toContain('--disable-gpu');
    expect(args).toContain('--disable-gpu-compositing');
    expect(args).toContain('--disable-webgl');
    expect(args).toContain('--disable-3d-apis');
    expect(args).toContain('--disable-accelerated-2d-canvas');
    expect(args).toContain('--password-store=basic');
    expect(args).toContain('--use-mock-keychain');
    expect(args).toContain('--disable-sync');
    // Omitted on Xvfb so X11 2D painting works cleanly
    expect(args).not.toContain('--disable-software-rasterizer');
    expect(args).not.toContain('--headless=new');
    expect(args).not.toContain('--headless');

    await ctx.close();
    expect(pageClose).toHaveBeenCalledOnce();
    expect(rawClose).toHaveBeenCalledOnce();
    expect(xvfbStop).toHaveBeenCalledOnce();
  });

  it('bounds hung ctx.close() with timeout and still stops ephemeral Xvfb cleanly', async () => {
    const xvfbStop = vi.fn(async () => undefined);
    const hungClose = vi.fn(() => new Promise<void>(() => {}));

    const ctx = await launchDelegateBrowserContext(
      {
        userDataDir: '/tmp/pikapi-hung-close-profile',
        headless: true,
        args: [...AUDIO_ONLY_CHROMIUM_FLAGS],
        env: {},
      },
      {
        startXvfb: async () => ({ display: ':94', stop: xvfbStop }),
        closeTimeoutMs: 60,
        launchPersistentContext: async () => ({
          pages: () => [],
          newPage: async () => {
            throw new Error('unused');
          },
          close: hungClose,
        }),
      },
    );

    const started = Date.now();
    await ctx.close();
    const elapsed = Date.now() - started;

    expect(hungClose).toHaveBeenCalledOnce();
    expect(xvfbStop).toHaveBeenCalledOnce();
    expect(elapsed).toBeLessThan(1_000);
  });

  it('stops Xvfb on launch failure and ignores SwiftShader in fallback headless mode', async () => {
    const xvfbStop = vi.fn(async () => undefined);
    await expect(
      launchDelegateBrowserContext(
        {
          userDataDir: '/tmp/pikapi-launch-fail-profile',
          headless: true,
          args: [...AUDIO_ONLY_CHROMIUM_FLAGS],
          env: {},
        },
        {
          startXvfb: async () => ({ display: ':95', stop: xvfbStop }),
          launchPersistentContext: async () => {
            throw new Error('chromium_launch_boom');
          },
        },
      ),
    ).rejects.toThrow('chromium_launch_boom');
    expect(xvfbStop).toHaveBeenCalledOnce();

    let fallbackOpts: Record<string, unknown> = {};
    const fallbackCtx = await launchDelegateBrowserContext(
      {
        userDataDir: '/tmp/pikapi-fallback-profile',
        headless: true,
        args: [...AUDIO_ONLY_CHROMIUM_FLAGS],
        env: {},
      },
      {
        startXvfb: async () => null,
        launchPersistentContext: async (_dir, opts) => {
          fallbackOpts = opts ?? {};
          return {
            pages: () => [],
            newPage: async () => {
              throw new Error('unused');
            },
            close: async () => undefined,
          };
        },
      },
    );

    expect(fallbackOpts['headless']).toBe(true);
    expect(fallbackOpts['args'] as string[]).toContain('--headless=new');
    expect(fallbackOpts['ignoreDefaultArgs'] as string[]).toEqual(
      expect.arrayContaining([
        '--mute-audio',
        '--enable-automation',
        '--enable-unsafe-swiftshader',
        '--headless',
      ]),
    );
    await fallbackCtx.close();
  });
});

describe('SelfHostedChromiumTransport', () => {
  it('launches browser only on join(), configures audio-only flags & PulseAudio env, and cleans up on leave()', async () => {
    const { bridge, stopSpy } = createMockPulseAudio();
    const { page, state } = createMockMeetPage({
      participants: [
        { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
        { name: 'Priya', email: 'priya@company.com', isSpeaking: true, isSelf: false },
      ],
    });

    let launchedOptions: LaunchPersistentBrowserOptions | null = null;
    let contextClosed = false;
    const launcher = vi.fn(async (opts: LaunchPersistentBrowserOptions): Promise<BrowserContextLike> => {
      launchedOptions = opts;
      return {
        pages: () => [page],
        newPage: async () => page,
        route: async () => undefined,
        close: async () => {
          contextClosed = true;
        },
      };
    });

    const transport = new SelfHostedChromiumTransport({
      userDataDir: '/tmp/pikapi-profile',
      delegateEmail: 'kunal.ai@company.com',
      pollIntervalMs: 30,
      pulseAudio: bridge,
      browserLauncher: launcher,
    });

    // Browser is NOT launched in constructor
    expect(launcher).not.toHaveBeenCalled();

    const admittedEvents: number[] = [];
    const joinedParticipants: MeetingParticipant[] = [];
    const chatMessages: MeetChatMessage[] = [];
    const speakerChanges: Array<MeetingParticipant | null> = [];
    const disconnectedReasons: Array<string | undefined> = [];

    transport.on('admitted', () => admittedEvents.push(Date.now()));
    transport.on('participant_joined', (p) => joinedParticipants.push(p));
    transport.on('chat_message', (m) => chatMessages.push(m));
    transport.on('active_speaker_changed', (s) => speakerChanges.push(s));
    transport.on('disconnected', (r) => disconnectedReasons.push(r));

    await transport.join({
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      delegateEmail: 'kunal.ai@company.com',
    });

    expect(launcher).toHaveBeenCalledTimes(1);
    expect(launchedOptions).not.toBeNull();
    expect(launchedOptions!.userDataDir).toBe('/tmp/pikapi-profile');
    expect(launchedOptions!.args).toEqual(expect.arrayContaining([...AUDIO_ONLY_CHROMIUM_FLAGS]));
    expect(launchedOptions!.env['PULSE_SINK']).toBe('meet_out_sink');
    expect(launchedOptions!.env['PULSE_SOURCE']).toBe('agent_mic_source');

    // Pre-join muted mic and turned off camera, admitted muted
    expect(state.preJoinMicMuted).toBe(true);
    expect(state.preJoinCamOff).toBe(true);
    expect(transport.isMuted()).toBe(true);
    expect(admittedEvents).toHaveLength(1);

    // Mute/Unmute toggles Meet DOM state
    await transport.unmute();
    expect(transport.isMuted()).toBe(false);
    expect(state.inCallMicMuted).toBe(false);

    await transport.mute();
    expect(transport.isMuted()).toBe(true);
    expect(state.inCallMicMuted).toBe(true);

    // sendChat auto-chunks >500 chars
    const longChat = Array.from({ length: 25 }, (_, i) => `Sentence number ${i + 1} with details.`).join(' ');
    await transport.sendChat(longChat);
    expect(state.sentChats.length).toBeGreaterThan(1);
    for (const chunk of state.sentChats) {
      expect(chunk.length).toBeLessThanOrEqual(500);
    }

    // Active speaker & participant polling
    const activeSpeaker = await transport.getActiveSpeaker();
    expect(activeSpeaker?.name).toBe('Priya');

    state.chatMessages.push({
      id: 'remote-msg-1',
      senderName: 'Priya',
      text: 'Kunal, status?',
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(joinedParticipants.some((p) => p.name === 'Priya')).toBe(true);
    expect(speakerChanges.some((s) => s?.name === 'Priya')).toBe(true);
    expect(chatMessages.some((m) => m.senderName === 'Priya' && !m.isSelf)).toBe(true);

    // Leave cleans up browser context & PulseAudio completely
    await transport.leave('test_done');
    expect(state.closed).toBe(true);
    expect(contextClosed).toBe(true);
    expect(stopSpy).toHaveBeenCalled();
    expect(disconnectedReasons).toEqual(['test_done']);
  });

  it('throws DelegateAuthRequiredError and cleans up browser + PulseAudio on accounts.google.com or marketing redirect', async () => {
    for (const redirectUrl of [
      'https://accounts.google.com/v3/signin/identifier',
      'https://workspace.google.com/products/meet/',
    ]) {
      const { bridge, stopSpy } = createMockPulseAudio();
      const { page } = createMockMeetPage({ url: redirectUrl });

      let contextClosed = false;
      const transport = new SelfHostedChromiumTransport({
        pulseAudio: bridge,
        browserLauncher: async () => ({
          pages: () => [page],
          newPage: async () => page,
          close: async () => {
            contextClosed = true;
          },
        }),
      });

      await expect(
        transport.join({ meetUrl: 'https://meet.google.com/abc-defg-hij' }),
      ).rejects.toBeInstanceOf(DelegateAuthRequiredError);

      expect(contextClosed).toBe(true);
      expect(stopSpy).toHaveBeenCalled();
    }
  });

  it('handles lobby waiting -> admitted transition and host_ended exit cleanly', async () => {
    const { bridge } = createMockPulseAudio();
    const { page, state } = createMockMeetPage({
      inLobby: false,
    });

    // Make only Ask to join visible initially
    const origLocator = page.locator.bind(page);
    page.locator = (selector: string) => {
      if (MEET_SELECTORS.joinNowButton.candidates.some((c) => c.selector === selector)) {
        return {
          count: async () => 0,
          isVisible: async () => false,
          first() {
            return this;
          },
        };
      }
      return origLocator(selector);
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    const events: string[] = [];
    transport.on('lobby_waiting', () => events.push('lobby_waiting'));
    transport.on('admitted', () => events.push('admitted'));
    transport.on('host_ended', () => events.push('host_ended'));

    await transport.join({ meetUrl: 'https://meet.google.com/lobby-call' });
    expect(events).toEqual(['lobby_waiting']);

    // Host admits bot
    state.inLobby = false;
    state.inCall = true;
    await new Promise((r) => setTimeout(r, 80));
    expect(events).toEqual(['lobby_waiting', 'admitted']);

    // Host ends call
    state.callEnded = true;
    state.inCall = false;
    await new Promise((r) => setTimeout(r, 80));
    expect(events).toEqual(['lobby_waiting', 'admitted', 'host_ended']);
  });

  it('waits for delayed SPA hydration, dismisses pre-join dialog, fills guest name, and clicks Ask to join once enabled', async () => {
    const { bridge } = createMockPulseAudio();
    let hydrationChecks = 0;
    let dialogVisible = false;
    let guestName = '';
    let inLobby = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/cqo-ovqw-aaz',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isDismiss = MEET_SELECTORS.preJoinDismissDialog.candidates.some(
          (c) => c.selector === selector,
        );
        const isGuestInput = MEET_SELECTORS.preJoinGuestNameInput.candidates.some(
          (c) => c.selector === selector,
        );
        const isAskJoin = MEET_SELECTORS.askToJoinButton.candidates.some(
          (c) => c.selector === selector,
        );
        const isLobbyWait = MEET_SELECTORS.lobbyWaitingIndicator.candidates.some(
          (c) => c.selector === selector,
        );

        const ready = hydrationChecks >= 2;
        if (selector === MEET_SELECTORS.leaveCallButton.candidates[0].selector) {
          hydrationChecks += 1;
          if (hydrationChecks === 2) {
            dialogVisible = true;
          }
        }

        const matched =
          (isDismiss && dialogVisible) ||
          (isGuestInput && ready && !dialogVisible && !inLobby) ||
          (isAskJoin && ready && !dialogVisible && !inLobby) ||
          (isLobbyWait && inLobby);

        const loc: LocatorLike = {
          count: async () => (matched ? 1 : 0),
          isVisible: async () => matched,
          isDisabled: async () => isAskJoin && guestName.trim().length === 0,
          inputValue: async () => guestName,
          first: () => loc,
          fill: async (val: string) => {
            if (isGuestInput) guestName = val;
          },
          click: async () => {
            if (isDismiss) dialogVisible = false;
            if (isAskJoin) inLobby = true;
          },
        };
        return loc;
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 3_000,
      displayName: 'Kunal AI Delegate',
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    const events: string[] = [];
    transport.on('lobby_waiting', () => events.push('lobby_waiting'));

    await transport.join({ meetUrl: 'https://meet.google.com/cqo-ovqw-aaz' });
    expect(dialogVisible).toBe(false);
    expect(guestName).toBe('Kunal AI Delegate');
    expect(events).toEqual(['lobby_waiting']);

    await transport.leave('done');
  });

  it('throws DelegateAuthRequiredError when Meet renders explicit sign-in restriction notice', async () => {
    const { bridge, stopSpy } = createMockPulseAudio();
    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/org-only-room',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isAuthReq = MEET_SELECTORS.preJoinAuthRequired.candidates.some(
          (c) => c.selector === selector,
        );
        const loc: LocatorLike = {
          count: async () => (isAuthReq ? 1 : 0),
          isVisible: async () => isAuthReq,
          first: () => loc,
          textContent: async () => "You can't join this video call",
        };
        return loc;
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 1_000,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    await expect(
      transport.join({ meetUrl: 'https://meet.google.com/org-only-room' }),
    ).rejects.toBeInstanceOf(DelegateAuthRequiredError);
    expect(stopSpy).toHaveBeenCalled();
  });

  it('includes document title, visible buttons, and page snippet in pre-join timeout diagnostics', async () => {
    const { bridge } = createMockPulseAudio();
    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/zdx-gfqm-jyu',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (): LocatorLike => {
        const loc: LocatorLike = {
          count: async () => 0,
          isVisible: async () => false,
          first: () => loc,
        };
        return loc;
      },
      evaluate: (async () => ({
        title: 'Meet - zdx-gfqm-jyu',
        readyState: 'complete',
        snippet: 'Your browser cannot start a video call right now',
        visibleButtons: ['Return to home screen', 'Send feedback'],
      })) as NonNullable<BrowserPageLike['evaluate']>,
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 500,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    await expect(
      transport.join({ meetUrl: 'https://meet.google.com/zdx-gfqm-jyu' }),
    ).rejects.toThrow(
      /title="Meet - zdx-gfqm-jyu".*buttons=\[Return to home screen, Send feedback\].*page="Your browser cannot start a video call right now"/,
    );
  });

  it('falls back to body locator text and logs evalError when evaluate throws during pre-join failure', async () => {
    const { bridge } = createMockPulseAudio();
    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/eval-err-room',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const loc: LocatorLike = {
          count: async () => 0,
          isVisible: async () => false,
          first: () => loc,
          innerText: async () => (selector === 'body' ? 'Fallback body text from Meet' : ''),
        };
        return loc;
      },
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 500,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    await expect(
      transport.join({ meetUrl: 'https://meet.google.com/eval-err-room' }),
    ).rejects.toThrow(
      /page="Fallback body text from Meet".*evalError="Execution context was destroyed"/,
    );
  });

  it('extends pre-join wait once when Meet is still on "Getting ready..." at initial deadline', async () => {
    const { bridge } = createMockPulseAudio();
    let extendedOnce = false;
    let inLobby = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/slow-init-room',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isAskJoin = MEET_SELECTORS.askToJoinButton.candidates.some(
          (c) => c.selector === selector,
        );
        const isLobbyWait = MEET_SELECTORS.lobbyWaitingIndicator.candidates.some(
          (c) => c.selector === selector,
        );
        const matched = (isAskJoin && extendedOnce && !inLobby) || (isLobbyWait && inLobby);
        const loc: LocatorLike = {
          count: async () => (matched ? 1 : 0),
          isVisible: async () => matched,
          isDisabled: async () => false,
          first: () => loc,
          click: async () => {
            if (isAskJoin) inLobby = true;
          },
        };
        return loc;
      },
      evaluate: (async () => {
        extendedOnce = true;
        return {
          title: 'Google Meet',
          readyState: 'complete',
          snippet: 'Getting ready... System info will be sent to confirm you are not a bot',
          visibleButtons: [],
        };
      }) as NonNullable<BrowserPageLike['evaluate']>,
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 500,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    const events: string[] = [];
    transport.on('lobby_waiting', () => events.push('lobby_waiting'));

    await transport.join({ meetUrl: 'https://meet.google.com/slow-init-room' });
    expect(extendedOnce).toBe(true);
    expect(events).toEqual(['lobby_waiting']);
    await transport.leave('done');
  });

  it('stays in lobby_waiting while Meet waiting-room banner and Leave call button are both visible, then admits once banner disappears', async () => {
    const { bridge } = createMockPulseAudio();
    let inLobby = false;
    let leaveVisible = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/owq-sgqh-iea',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isAskJoin = MEET_SELECTORS.askToJoinButton.candidates.some(
          (c) => c.selector === selector,
        );
        const isLobbyWait = MEET_SELECTORS.lobbyWaitingIndicator.candidates.some(
          (c) => c.selector === selector,
        );
        const isLeave = MEET_SELECTORS.leaveCallButton.candidates.some(
          (c) => c.selector === selector,
        );
        const matched =
          (isAskJoin && !inLobby && !leaveVisible) ||
          (isLobbyWait && inLobby) ||
          (isLeave && leaveVisible);
        const loc: LocatorLike = {
          count: async () => (matched ? 1 : 0),
          isVisible: async () => matched,
          isDisabled: async () => false,
          first: () => loc,
          click: async () => {
            if (isAskJoin) {
              inLobby = true;
              leaveVisible = true;
            }
          },
        };
        return loc;
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    const events: string[] = [];
    transport.on('lobby_waiting', () => events.push('lobby_waiting'));
    transport.on('admitted', () => events.push('admitted'));

    await transport.join({ meetUrl: 'https://meet.google.com/owq-sgqh-iea' });
    await new Promise((r) => setTimeout(r, 80));
    expect(events).toEqual(['lobby_waiting']);

    inLobby = false;
    await new Promise((r) => setTimeout(r, 80));
    expect(events).toEqual(['lobby_waiting', 'admitted']);
    await transport.leave('done');
  });

  it('throws MEET_JOIN_ERROR when Google Meet renders a join problem screen after clicking Join', async () => {
    const { bridge } = createMockPulseAudio();
    let clicked = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/err-room',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isAskJoin = MEET_SELECTORS.askToJoinButton.candidates.some(
          (c) => c.selector === selector,
        );
        const isJoinProblem = MEET_SELECTORS.joinProblemIndicator.candidates.some(
          (c) => c.selector === selector,
        );
        const matched = (isAskJoin && !clicked) || (isJoinProblem && clicked);
        const loc: LocatorLike = {
          count: async () => (matched ? 1 : 0),
          isVisible: async () => matched,
          isDisabled: async () => false,
          first: () => loc,
          click: async () => {
            if (isAskJoin) clicked = true;
          },
        };
        return loc;
      },
      evaluate: (async () => ({
        title: 'Meet',
        readyState: 'complete',
        snippet: 'Sorry, we have encountered a problem with joining this video call.',
        visibleButtons: ['Return to home screen'],
      })) as NonNullable<BrowserPageLike['evaluate']>,
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    await expect(
      transport.join({ meetUrl: 'https://meet.google.com/err-room' }),
    ).rejects.toThrow(/Google Meet reported a problem joining the call/);
  });

  it('does not falsely classify a short human chat message as isSelf when it is a substring of bot intro', async () => {
    const { bridge } = createMockPulseAudio();
    const intro =
      "Hi everyone, I'm Kunal's AI delegate taking notes. Feel free to mention me if you need an update from Kunal.";
    let sentIntro = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/chat-sub-test',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      locator: (selector: string): LocatorLike => {
        const isLeave = MEET_SELECTORS.leaveCallButton.candidates.some((c) => c.selector === selector);
        const isTextarea = MEET_SELECTORS.chatTextarea.candidates.some((c) => c.selector === selector);
        const isSend = MEET_SELECTORS.chatSendButton.candidates.some((c) => c.selector === selector);
        const matched = isLeave || isTextarea || isSend;
        const loc: LocatorLike = {
          count: async () => (matched ? 1 : 0),
          isVisible: async () => matched,
          isDisabled: async () => false,
          first: () => loc,
          fill: async () => undefined,
          click: async () => {
            if (isSend) sentIntro = true;
          },
        };
        return loc;
      },
      evaluate: (async (fn: (...args: unknown[]) => unknown) => {
        const fnSrc = fn.toString();
        if (fnSrc.includes('data-participant-id')) {
          return [];
        }
        if (fnSrc.includes('data-message-id')) {
          if (!sentIntro) return [];
          return [
            { id: 'm1', senderName: 'Kunal AI', text: intro },
            { id: 'm2', senderName: 'Alice', text: 'need an update from Kunal' },
          ];
        }
        return [];
      }) as NonNullable<BrowserPageLike['evaluate']>,
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 20,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    const received: Array<{ id?: string; text: string; isSelf: boolean }> = [];
    transport.on('chat_message', (msg) =>
      received.push({ id: msg.id, text: msg.text, isSelf: Boolean(msg.isSelf) }),
    );

    await transport.join({ meetUrl: 'https://meet.google.com/chat-sub-test' });
    await transport.sendChat(intro);
    await new Promise((r) => setTimeout(r, 70));

    expect(received).toHaveLength(2);
    expect(received.find((m) => m.id === 'm1')?.isSelf).toBe(true);
    expect(received.find((m) => m.id === 'm2')?.isSelf).toBe(false);

    await transport.leave('done');
  });

  it('fails join() immediately when page crashes during pre-join instead of hanging until timeout', async () => {
    const { bridge } = createMockPulseAudio();
    const pageEvents = new EventEmitter();

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/crash-prejoin',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      on: (ev, fn) => {
        pageEvents.on(ev, fn);
      },
      off: (ev, fn) => {
        pageEvents.off(ev, fn);
      },
      locator: (): LocatorLike => {
        const loc: LocatorLike = {
          count: async () => 0,
          isVisible: async () => false,
          first: () => loc,
        };
        return loc;
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 25,
      joinTimeoutMs: 10_000,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => undefined,
      }),
    });

    setTimeout(() => {
      pageEvents.emit('crash');
    }, 40);

    const started = Date.now();
    await expect(
      transport.join({ meetUrl: 'https://meet.google.com/crash-prejoin' }),
    ).rejects.toThrow(/crashed during Google Meet pre-join/i);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('awaits in-flight cleanupResources when leave() races with unexpected browser disconnect', async () => {
    const { bridge } = createMockPulseAudio();
    const pageEvents = new EventEmitter();
    let contextCloseResolved = false;

    const page: BrowserPageLike = {
      url: () => 'https://meet.google.com/race-cleanup',
      goto: async () => undefined,
      addInitScript: async () => undefined,
      on: (ev, fn) => {
        pageEvents.on(ev, fn);
      },
      off: (ev, fn) => {
        pageEvents.off(ev, fn);
      },
      locator: (selector: string): LocatorLike => {
        const isLeave = MEET_SELECTORS.leaveCallButton.candidates.some((c) => c.selector === selector);
        const loc: LocatorLike = {
          count: async () => (isLeave ? 1 : 0),
          isVisible: async () => isLeave,
          first: () => loc,
        };
        return loc;
      },
      isClosed: () => false,
      close: async () => undefined,
    };

    const transport = new SelfHostedChromiumTransport({
      pollIntervalMs: 100,
      pulseAudio: bridge,
      browserLauncher: async () => ({
        pages: () => [page],
        newPage: async () => page,
        close: async () => {
          await new Promise((r) => setTimeout(r, 60));
          contextCloseResolved = true;
        },
      }),
    });

    await transport.join({ meetUrl: 'https://meet.google.com/race-cleanup' });
    pageEvents.emit('crash');
    // Immediately call leave() while handleUnexpectedDisconnect is still closing context
    await transport.leave('caller_cleanup');
    expect(contextCloseResolved).toBe(true);
  });
});
