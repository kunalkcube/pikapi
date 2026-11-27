import { expect, test } from '@playwright/test';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const TURN_ID = '55555555-5555-4555-8555-555555555555';
const ACTION_ID = '77777777-7777-4777-8777-777777777777';
const CSRF_TOKEN = 'e2e-csrf-token-123';

test.describe('Pikapi Web Cockpit E2E Smoke', () => {
  test('navigates login -> schedule -> live SSE cockpit -> meetings Q&A -> vault guardrails', async ({
    page,
  }) => {
    let authenticated = false;
    const recordedCommands: Array<{ csrf: string | undefined; body: unknown }> = [];
    let savedRules = ['compensation', 'HR'];

    const sampleMeeting = {
      id: MEETING_ID,
      userId: '00000000-0000-4000-8000-000000000001',
      calendarEventId: 'cal-11am',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      title: 'Daily 11:00 AM Engineering Sync',
      description: 'Daily standup',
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
      morningNote: null,
      briefPreview: {
        compiledAt: '2026-11-26T10:45:00.000Z',
        summary: 'OAuth migration done; integration tests running today.',
        recentDecisionsCount: 1,
        openActionItemsCount: 1,
        keyFactsCount: 1,
      },
      compiledBriefJson: {
        compiledAt: '2026-11-26T10:45:00.000Z',
        summary: 'OAuth migration done; integration tests running today.',
        recentDecisions: ['Use pgvector HNSW for hybrid retrieval'],
        openActionItems: ['Verify kcube memory limits'],
        keyFacts: ['verloc gateway at 192.168.31.142:8787'],
        citedChunkIds: [],
      },
      lastError: null,
      joinedAt: null,
      endedAt: null,
      createdAt: '2026-11-26T08:00:00.000Z',
      updatedAt: '2026-11-26T10:45:00.000Z',
    };

    const samplePersona = {
      id: '33333333-3333-4333-8333-333333333333',
      userId: '00000000-0000-4000-8000-000000000001',
      roleSummary: 'Staff Backend Engineer',
      currentFocus: 'OAuth integration tests',
      styleGuide: 'Concise, 1-3 sentences.',
      styleExamples: [{ context: 'Status check', reply: 'OAuth migration finished yesterday.' }],
      neverDiscloseRules: savedRules,
      voiceId: null,
      gmailAllowlist: ['label:engineering'],
      driveAllowlist: ['folder:1234567890abcdef'],
      ownerPresencePolicy: 'shadow_notetaker',
      dailyAutoJoinDefault: true,
      createdAt: '2026-11-25T08:00:00.000Z',
      updatedAt: '2026-11-26T08:00:00.000Z',
    };

    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const method = request.method();

      if (path === '/api/auth/login' && method === 'POST') {
        authenticated = true;
        await route.fulfill({
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': `pikapi_csrf=${CSRF_TOKEN}; Path=/; SameSite=Lax`,
          },
          body: JSON.stringify({
            authenticated: true,
            user: { email: 'kunal@company.com' },
            csrfToken: CSRF_TOKEN,
          }),
        });
        return;
      }

      if (path === '/api/auth/session' && method === 'GET') {
        if (!authenticated) {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'unauthorized', message: 'Login required' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            authenticated: true,
            user: { email: 'kunal@company.com' },
            csrfToken: CSRF_TOKEN,
          }),
        });
        return;
      }

      if (path === '/api/oauth/google/status') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            connected: true,
            provider: 'google',
            scopes: ['calendar', 'gmail', 'drive'],
            expiresAt: null,
            needsAuth: false,
            delegateEmail: 'kunal.ai@company.com',
          }),
        });
        return;
      }

      if (path === '/api/delegate/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            delegate: {
              status: 'valid',
              delegateEmail: 'kunal.ai@company.com',
              lastCheckedAt: new Date().toISOString(),
            },
            activeBot: {
              workerId: 'meet-bot-1',
              meetingId: MEETING_ID,
              title: sampleMeeting.title,
              startedAt: new Date().toISOString(),
            },
            connectivity: {
              redis: { configured: true, ok: true, latencyMs: 2 },
              verloc: { configured: true, ok: true, latencyMs: 14 },
              deepgram: { configured: true, ok: true },
              fishAudio: { configured: true, ok: true },
            },
            checkedAt: new Date().toISOString(),
          }),
        });
        return;
      }

      if (path === '/api/meetings' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ meetings: [sampleMeeting] }),
        });
        return;
      }

      if (path === `/api/meetings/${MEETING_ID}` && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ meeting: sampleMeeting }),
        });
        return;
      }

      if (path === `/api/meetings/${MEETING_ID}/stream` && method === 'GET') {
        const sseBody = [
          `event: snapshot\ndata: ${JSON.stringify({
            meeting: {
              id: MEETING_ID,
              title: sampleMeeting.title,
              state: 'ACTIVE_LISTENING',
              version: 2,
              meetUrl: sampleMeeting.meetUrl,
              scheduledStart: sampleMeeting.scheduledStart,
              scheduledEnd: sampleMeeting.scheduledEnd,
              joinedAt: null,
              endedAt: null,
            },
            segments: [
              {
                id: '44444444-4444-4444-8444-444444444444',
                meetingId: MEETING_ID,
                speakerName: 'Priya',
                speakerEmail: 'priya@company.com',
                text: 'Kunal, can we ship the billing change on Friday?',
                source: 'audio',
                startedAtMs: 15000,
                endedAtMs: 18500,
                isFinal: true,
                createdAt: new Date().toISOString(),
              },
            ],
            turns: [],
            timestamp: new Date().toISOString(),
          })}\n\n`,
          `event: tier2_approval_requested\ndata: ${JSON.stringify({
            type: 'tier2_approval_requested',
            meetingId: MEETING_ID,
            turnId: TURN_ID,
            question: 'Can we ship the billing change on Friday?',
            suggestedReply: 'Yes, Kunal approved Friday once integration tests pass.',
            timestamp: new Date().toISOString(),
          })}\n\n`,
        ].join('');

        await route.fulfill({
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
          body: sseBody,
        });
        return;
      }

      if (path === `/api/meetings/${MEETING_ID}/commands` && method === 'POST') {
        const commandBody: unknown = request.postDataJSON();
        recordedCommands.push({
          csrf: request.headers()['x-csrf-token'],
          body: commandBody,
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, command: commandBody }),
        });
        return;
      }

      if (path === '/api/meetings/ask' && method === 'POST') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            question: 'What did Priya ask?',
            answer: 'Priya asked about shipping the billing change on Friday.',
            citations: [
              {
                meetingId: MEETING_ID,
                meetingTitle: sampleMeeting.title,
                speakerName: 'Priya',
                timestampMs: 15000,
                quote: 'Kunal, can we ship the billing change on Friday?',
              },
            ],
          }),
        });
        return;
      }

      if (path === `/api/meetings/${MEETING_ID}/details` && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            meeting: { ...sampleMeeting, state: 'READY' },
            summary: {
              id: '66666666-6666-4666-8666-666666666666',
              meetingId: MEETING_ID,
              tldr: 'Discussed OAuth migration and Friday billing schedule.',
              topicsJson: [{ title: 'Billing Ship Date', timestampMs: 15000, summary: 'Pending check' }],
              decisionsJson: [],
              deferredQuestionsJson: [],
              emailedAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            actionItems: {
              kunal: [
                {
                  id: ACTION_ID,
                  meetingId: MEETING_ID,
                  ownerBucket: 'kunal',
                  ownerName: 'Kunal',
                  title: 'Confirm Friday billing window',
                  dueHint: 'Today',
                  status: 'open',
                  sourceQuote: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              ],
              team: [],
              all: [],
            },
            agentTurns: [],
            transcriptSegments: [
              {
                id: '44444444-4444-4444-8444-444444444444',
                meetingId: MEETING_ID,
                speakerName: 'Priya',
                speakerEmail: 'priya@company.com',
                text: 'Kunal, can we ship the billing change on Friday?',
                source: 'audio',
                startedAtMs: 15000,
                endedAtMs: 18500,
                isFinal: true,
                createdAt: new Date().toISOString(),
              },
            ],
            deferredQuestions: [],
          }),
        });
        return;
      }

      if (path === `/api/action-items/${ACTION_ID}` && method === 'PATCH') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            actionItem: {
              id: ACTION_ID,
              meetingId: MEETING_ID,
              ownerBucket: 'kunal',
              ownerName: 'Kunal',
              title: 'Confirm Friday billing window',
              dueHint: 'Today',
              status: 'done',
              sourceQuote: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }),
        });
        return;
      }

      if (path === '/api/persona' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ persona: samplePersona }),
        });
        return;
      }

      if (path === '/api/persona' && method === 'PUT') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ persona: samplePersona }),
        });
        return;
      }

      if (path === '/api/persona/daily-note' && method === 'PUT') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            persona: { ...samplePersona, currentFocus: 'Deploying Pikapi T7 on kcube' },
            document: {
              id: 'doc-daily',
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
          }),
        });
        return;
      }

      if (path === '/api/persona/never-disclose') {
        if (method === 'PUT') {
          const body = request.postDataJSON() as { rules: string[] };
          savedRules = body.rules;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ rules: savedRules, persona: samplePersona }),
        });
        return;
      }

      if (path === '/api/workspace/allowlists') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            gmailAllowlist: samplePersona.gmailAllowlist,
            driveAllowlist: samplePersona.driveAllowlist,
          }),
        });
        return;
      }

      if (path === '/api/context/documents') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ documents: [] }),
        });
        return;
      }

      if (path === '/api/context/search' && method === 'POST') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            results: [
              {
                chunkId: 'chunk-1',
                documentId: 'doc-1',
                sourceType: 'vault',
                sourceId: 'manual-1',
                sensitivity: 'internal_only',
                chunkIndex: 0,
                content: 'kcube runs Postgres 16 + Redis 7 under 1.5 GB.',
                metadata: {},
                rrfScore: 0.0412,
                vectorRank: 1,
                bm25Rank: 1,
              },
            ],
            droppedRestrictedCount: 1,
            redactedRulesMatched: [],
          }),
        });
        return;
      }

      await route.fulfill({ status: 404, body: JSON.stringify({ error: 'not_found' }) });
    });

    // 1. Login
    await page.goto('/login');
    await page.getByLabel(/Dashboard Password/i).fill('super-secret-password');
    await page.getByRole('button', { name: /Sign in to Cockpit/i }).click();

    // 2. Today & Schedule + System Status Popover
    await expect(page.getByRole('heading', { name: /Today & Schedule/i })).toBeVisible();
    await expect(page.getByText('4/4 Healthy')).toBeVisible();
    await page.getByRole('button', { name: /System status and controls/i }).click();
    await expect(page.getByText('Google Workspace Connected')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Daily 11:00 AM Engineering Sync').first()).toBeVisible();

    await page.getByLabel(/What I’m working on today/i).fill('Deploying Pikapi T7 on kcube');
    await page.getByRole('button', { name: 'Save Daily Status' }).click();
    await expect(page.getByText(/Saved to Context Vault/i)).toBeVisible();

    // 3. Navigate to Live Cockpit & verify SSE + Tier-2 + Kill-Switches
    await page.getByRole('link', { name: 'Open Live Cockpit' }).first().click();
    await expect(page).toHaveURL(`/live/${MEETING_ID}`);
    await expect(page.getByText('Kunal, can we ship the billing change on Friday?')).toBeVisible();
    await expect(page.getByText(/Tier-2 Commitment Approval Requested/i)).toBeVisible();

    await page.getByRole('button', { name: /Approve & Speak Reply/i }).click();
    await page.getByRole('button', { name: /Mute Agent/i }).click();
    await page.getByRole('button', { name: /^Leave Call$/i }).click();
    await page.getByRole('button', { name: /Confirm Leave/i }).click();

    expect(recordedCommands.length).toBe(3);
    expect(recordedCommands[0]?.csrf).toBe(CSRF_TOKEN);
    expect(recordedCommands[0]?.body).toMatchObject({ type: 'approve_tier2', turnId: TURN_ID });
    expect(recordedCommands[1]?.body).toMatchObject({ type: 'mute' });
    expect(recordedCommands[2]?.body).toMatchObject({ type: 'leave' });

    // 4. Navigate to Meetings -> click citation -> Meeting Detail
    await page.getByRole('link', { name: 'Meetings', exact: true }).click();
    await expect(page).toHaveURL('/meetings');
    await page
      .getByPlaceholder(/What did the team decide/i)
      .fill('What did Priya ask?');
    await page.getByRole('button', { name: /Ask Meetings/i }).click();
    await expect(
      page.getByText('Priya asked about shipping the billing change on Friday.'),
    ).toBeVisible();

    await page.getByRole('link', { name: /Daily 11:00 AM Engineering Sync · Priya/i }).click();
    await expect(page).toHaveURL(`/meetings/${MEETING_ID}?t=15000`);
    await page.getByRole('button', { name: 'done' }).click();

    // 5. Navigate to Context Vault & Guardrails
    await page.getByRole('link', { name: 'Context Vault', exact: true }).click();
    await expect(page).toHaveURL('/vault');
    await page.getByPlaceholder(/compensation, HR reviews/i).fill('merger-plans');
    await page.getByRole('button', { name: 'Add Rule' }).click();
    await page.getByRole('button', { name: /Save Never-Disclose Rules/i }).click();
    await expect(page.getByText(/Saved 3 never-disclose rule/i)).toBeVisible();

    await page.getByPlaceholder(/What is the status of OAuth/i).fill('kcube memory');
    await page.getByRole('button', { name: /Run Search/i }).click();
    await expect(page.getByText('kcube runs Postgres 16 + Redis 7 under 1.5 GB.')).toBeVisible();
  });
});
