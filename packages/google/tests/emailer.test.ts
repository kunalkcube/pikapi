import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  GoogleGmailClient,
  WorkspaceEmailer,
  buildRfc2822MimeMessage,
  renderAuthExpiredAlertEmail,
  renderPostCallRecapEmail,
  sanitizeHttpUrl,
} from '../src/index.js';

describe('WorkspaceEmailer & Gmail MIME Sending', () => {
  it('renders post-call recap email with TL;DR, timestamped topics, decisions, Kunal vs Team actions, audit, and deferred follow-ups', async () => {
    let sentRawBase64Url = '';
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(input instanceof Request ? input.url : input.toString()).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
      expect(init?.method).toBe('POST');
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { raw: string };
      sentRawBase64Url = body.raw;
      return new Response(JSON.stringify({ id: 'gmail-msg-1', threadId: 'gmail-th-1' }), {
        status: 200,
      });
    });

    const gmailClient = new GoogleGmailClient({
      getAccessToken: async () => 'access-token',
      fetchFn: fetchMock,
    });
    const emailer = new WorkspaceEmailer({ gmailClient });

    const recapInput = {
      to: 'kunal@company.com',
      meeting: {
        id: randomUUID(),
        title: 'Daily 11:00 AM Engineering Sync <v2>',
        scheduledStart: new Date('2026-11-26T11:00:00.000Z'),
        scheduledEnd: new Date('2026-11-26T11:30:00.000Z'),
        meetUrl: 'https://meet.google.com/abc-defg-hij',
      },
      summary: {
        tldr: 'OAuth & Calendar sync shipped; deployment stays Friday pending load test.',
        topicsJson: [
          {
            title: 'OAuth Migration',
            timestampMs: 135_000, // 02:15
            summary: 'AES-256-GCM token storage verified on staging.',
          },
        ],
        decisionsJson: [
          {
            summary: 'Use BullMQ delayed jobs for T-60m/T-15m/T-1m scheduling.',
            owner: 'Kunal',
            timestampMs: 300_000,
          },
        ],
        deferredQuestionsJson: [
          {
            question: 'Can we move the production cutover from Friday to Thursday?',
            askedBy: 'Priya',
            timestampMs: 420_000,
          },
        ],
      },
      actionItems: [
        {
          ownerBucket: 'kunal' as const,
          ownerName: 'Kunal',
          title: 'Confirm Thursday vs Friday cutover window',
          dueHint: 'Today 4 PM',
          status: 'open' as const,
          sourceQuote: 'Let Kunal confirm after standup',
        },
        {
          ownerBucket: 'team' as const,
          ownerName: 'Alex',
          title: 'Run kcube memory stress benchmark',
          dueHint: 'Tomorrow',
          status: 'open' as const,
          sourceQuote: 'Alex will run the benchmark',
        },
      ],
      agentTurns: [
        {
          tier: 'tier1_grounded_fact' as const,
          channel: 'voice' as const,
          spokenText: 'Kunal finished the OAuth encryption layer yesterday and is testing Calendar sync today.',
          status: 'spoken' as const,
          citedChunkIds: [randomUUID()],
          createdAt: new Date('2026-11-26T11:05:00.000Z'),
        },
      ],
      dashboardUrl: 'https://pikapi.local/meetings/123',
    };

    const rendered = renderPostCallRecapEmail(recapInput);
    expect(rendered.subject).toContain('Daily 11:00 AM Engineering Sync <v2>');
    expect(rendered.html).toContain('Daily 11:00 AM Engineering Sync &lt;v2&gt;');
    expect(rendered.html).toContain('02:15');
    expect(rendered.html).toContain('Action Items for Kunal');
    expect(rendered.html).toContain('Team Action Items');
    expect(rendered.html).toContain('Agent Reply Audit');
    expect(rendered.html).toContain('Deferred Follow-Ups');
    expect(rendered.text).toContain('ACTION ITEMS FOR KUNAL');
    expect(rendered.text).toContain('TEAM ACTION ITEMS');
    expect(rendered.text).toContain('[02:15] OAuth Migration');

    const sent = await emailer.sendPostCallRecap(recapInput);
    expect(sent.id).toBe('gmail-msg-1');

    // Decode raw base64url RFC 2822 MIME message and verify structure
    const rawMime = Buffer.from(sentRawBase64Url, 'base64url').toString('utf8');
    expect(rawMime).toContain('To: kunal@company.com\r\n');
    expect(rawMime).toContain('MIME-Version: 1.0\r\n');
    expect(rawMime).toContain('Content-Type: multipart/alternative;');
    expect(rawMime).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(rawMime).toContain('Content-Type: text/html; charset="UTF-8"');
  });

  it('prevents RFC 2822 CRLF header injection, escapes untrusted HTML/XSS, sanitizes javascript: URLs, and retries transient 429 cleanly', async () => {
    // CRLF header injection in To/From/Reply-To/Subject must be neutralized
    const mime = buildRfc2822MimeMessage({
      to: 'kunal@company.com\r\nBcc: attacker@evil.com',
      from: 'bot@company.com\nX-Injected: yes',
      replyTo: 'reply@company.com\r\nCc: leak@evil.com',
      subject: 'Recap\r\nBcc: shadow@evil.com 🚀',
      text: 'Plain text body',
      html: '<p>HTML body</p>',
    });
    const headerBlock = mime.split('\r\n\r\n')[0]!;
    expect(headerBlock).not.toMatch(/^Bcc:/im);
    expect(headerBlock).not.toMatch(/^Cc:/im);
    expect(headerBlock).not.toMatch(/^X-Injected:/im);
    expect(headerBlock).toContain('To: kunal@company.com\r\n');
    expect(headerBlock).toContain('From: bot@company.com\r\n');
    expect(headerBlock).toContain('Reply-To: reply@company.com\r\n');
    // Non-ASCII subject uses RFC 2047 UTF-8 Base64 encoding
    expect(headerBlock).toMatch(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/m);

    // Unsafe URL schemes in email href attributes are rejected
    expect(sanitizeHttpUrl('javascript:alert(1)')).toBe('#');
    expect(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe('#');
    expect(sanitizeHttpUrl('https://pikapi.local/meetings/1')).toBe('https://pikapi.local/meetings/1');

    // XSS payloads and invalid dates in email rendering are safely escaped
    const renderedAlert = renderAuthExpiredAlertEmail({
      to: 'kunal@company.com',
      delegateEmail: 'bot"><script>alert(1)</script>@company.com',
      nextMeetingTitle: 'Sync <img src=x onerror=alert(1)>\r\nBcc: evil@evil.com',
      nextMeetingStart: new Date('invalid-date'),
      reauthUrl: 'javascript:alert(1)',
    });
    expect(renderedAlert.subject).not.toContain('\r');
    expect(renderedAlert.subject).not.toContain('\n');
    expect(renderedAlert.html).not.toContain('<script>');
    expect(renderedAlert.html).not.toContain('<img src=x');
    expect(renderedAlert.html).toContain('href="#"');
    expect(renderedAlert.html).toContain('Unknown time');

    // Bounded retry on 429 Rate Limit
    let sendCalls = 0;
    const retryingGmail = new GoogleGmailClient({
      getAccessToken: async () => 'token',
      maxRetries: 2,
      retryBaseDelayMs: 1,
      fetchFn: async () => {
        sendCalls++;
        if (sendCalls === 1) {
          return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        return new Response(JSON.stringify({ id: 'msg-ok', threadId: 'th-ok' }), { status: 200 });
      },
    });
    const sent = await retryingGmail.sendRawEmail({
      to: 'kunal@company.com',
      subject: 'Retry test',
      text: 'ok',
      html: '<p>ok</p>',
    });
    expect(sendCalls).toBe(2);
    expect(sent.id).toBe('msg-ok');
  });

  it('sends auth expired alert and lobby alerts cleanly', async () => {
    const sentSubjects: string[] = [];
    const gmailClient = new GoogleGmailClient({
      getAccessToken: async () => 'access-token',
      fetchFn: async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { raw: string };
        const rawMime = Buffer.from(body.raw, 'base64url').toString('utf8');
        const subjectLine = rawMime
          .split('\r\n')
          .find((l) => l.startsWith('Subject: ')) ?? '';
        sentSubjects.push(subjectLine);
        return new Response(JSON.stringify({ id: `msg-${sentSubjects.length}`, threadId: 't' }), {
          status: 200,
        });
      },
    });

    const emailer = new WorkspaceEmailer({ gmailClient });

    await emailer.sendAuthExpiredAlert({
      to: 'kunal@company.com',
      delegateEmail: 'kunal.ai@company.com',
      nextMeetingTitle: 'Daily 11:00 AM Sync',
      nextMeetingStart: new Date('2026-11-26T11:00:00.000Z'),
      reauthUrl: 'https://pikapi.local/settings/auth',
    });

    await emailer.sendLobbyAlert({
      to: 'kunal@company.com',
      meetingTitle: 'Daily 11:00 AM Sync',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      status: 'waiting_2m',
      dashboardUrl: 'https://pikapi.local/meetings/123',
    });

    await emailer.sendLobbyAlert({
      to: 'kunal@company.com',
      meetingTitle: 'Daily 11:00 AM Sync',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      status: 'denied',
      dashboardUrl: 'https://pikapi.local/meetings/123',
    });

    expect(sentSubjects).toHaveLength(3);
    expect(sentSubjects[0]).toContain('Delegate Auth Expired');
    expect(sentSubjects[1]).toContain('Waiting in Lobby (2m+)');
    expect(sentSubjects[2]).toContain('Entry Denied');
  });
});
