import type { Logger } from '@pikapi/core';
import type {
  ActionItemRow,
  AgentTurnRow,
  MeetingRow,
  MeetingSummaryRow,
} from '@pikapi/db';
import type { GoogleGmailClient, SendRawEmailResponse } from './clients.js';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface SendPostCallRecapInput {
  to: string;
  meeting: Pick<MeetingRow, 'id' | 'title' | 'scheduledStart' | 'scheduledEnd' | 'meetUrl'>;
  summary: Pick<
    MeetingSummaryRow,
    'tldr' | 'topicsJson' | 'decisionsJson' | 'deferredQuestionsJson'
  >;
  actionItems: Array<
    Pick<ActionItemRow, 'ownerBucket' | 'ownerName' | 'title' | 'dueHint' | 'status' | 'sourceQuote'>
  >;
  agentTurns: Array<
    Pick<AgentTurnRow, 'tier' | 'channel' | 'spokenText' | 'status' | 'citedChunkIds' | 'createdAt'>
  >;
  dashboardUrl: string;
}

export interface SendAuthExpiredAlertInput {
  to: string;
  delegateEmail: string;
  nextMeetingTitle: string;
  nextMeetingStart: Date;
  reauthUrl: string;
}

export type LobbyAlertStatus = 'waiting_2m' | 'timeout_5m' | 'denied';

export interface SendLobbyAlertInput {
  to: string;
  meetingTitle: string;
  meetUrl: string;
  status: LobbyAlertStatus;
  dashboardUrl: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeSubject(value: string): string {
  // Remove CR, LF, NUL and ASCII control chars to prevent email header injection
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\0\x01-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function sanitizeHttpUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '#';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Reject relative/malformed/non-HTTP URLs in email href attributes
  }
  return '#';
}

function safeIsoDate(date: Date): string {
  return Number.isNaN(date.getTime()) ? 'Unknown time' : date.toISOString();
}

function formatTimestampMs(timestampMs?: number): string {
  if (timestampMs === undefined || timestampMs < 0) return '';
  const totalSeconds = Math.floor(timestampMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function renderPostCallRecapEmail(input: SendPostCallRecapInput): RenderedEmail {
  const { meeting, summary, actionItems, agentTurns, dashboardUrl } = input;
  const kunalItems = actionItems.filter((item) => item.ownerBucket === 'kunal');
  const teamItems = actionItems.filter((item) => item.ownerBucket === 'team');
  const spokenTurns = agentTurns.filter(
    (t) =>
      t.status === 'spoken' ||
      t.status === 'posted_chat' ||
      t.status === 'deferred' ||
      t.status === 'interrupted_barge_in',
  );

  const startIso = safeIsoDate(meeting.scheduledStart);
  const endIso = safeIsoDate(meeting.scheduledEnd);
  const dateLabel = Number.isNaN(meeting.scheduledStart.getTime())
    ? 'unknown-date'
    : startIso.slice(0, 10);
  const subject = sanitizeSubject(`[Pikapi Recap] ${meeting.title} (${dateLabel})`);
  const safeDashboardHref = sanitizeHttpUrl(dashboardUrl);

  // Plain-text body
  const textLines: string[] = [
    `PIKAPI MEETING RECAP: ${meeting.title}`,
    `Scheduled: ${startIso} - ${endIso}`,
    meeting.meetUrl ? `Meet URL: ${meeting.meetUrl}` : '',
    `Dashboard: ${dashboardUrl}`,
    '',
    '== TL;DR ==',
    summary.tldr || 'No summary generated.',
    '',
    '== TOPICS DISCUSSED ==',
    ...(summary.topicsJson.length > 0
      ? summary.topicsJson.map((topic) => {
          const ts = formatTimestampMs(topic.timestampMs);
          return `- ${ts ? `[${ts}] ` : ''}${topic.title}: ${topic.summary}`;
        })
      : ['- None recorded']),
    '',
    '== DECISIONS ==',
    ...(summary.decisionsJson.length > 0
      ? summary.decisionsJson.map((d) => {
          const ts = formatTimestampMs(d.timestampMs);
          const ownerPart = d.owner ? ` (Owner: ${d.owner})` : '';
          return `- ${ts ? `[${ts}] ` : ''}${d.summary}${ownerPart}`;
        })
      : ['- No formal decisions recorded']),
    '',
    '== ACTION ITEMS FOR KUNAL ==',
    ...(kunalItems.length > 0
      ? kunalItems.map(
          (a) =>
            `- [${a.status}] ${a.title}${a.dueHint ? ` (Due: ${a.dueHint})` : ''}`,
        )
      : ['- None']),
    '',
    '== TEAM ACTION ITEMS ==',
    ...(teamItems.length > 0
      ? teamItems.map(
          (a) =>
            `- [${a.status}] ${a.ownerName}: ${a.title}${a.dueHint ? ` (Due: ${a.dueHint})` : ''}`,
        )
      : ['- None']),
    '',
    '== AGENT REPLY AUDIT ==',
    ...(spokenTurns.length > 0
      ? spokenTurns.map(
          (turn) =>
            `- [${turn.status} via ${turn.channel} | ${turn.tier} | ${turn.citedChunkIds.length} citation(s)] ${turn.spokenText ?? '(silent)'}`,
        )
      : ['- Agent stayed silent for this meeting']),
    '',
    '== DEFERRED FOLLOW-UPS ==',
    ...(summary.deferredQuestionsJson.length > 0
      ? summary.deferredQuestionsJson.map((q) => {
          const ts = formatTimestampMs(q.timestampMs);
          const by = q.askedBy ? ` (Asked by ${q.askedBy})` : '';
          return `- ${ts ? `[${ts}] ` : ''}${q.question}${by}`;
        })
      : ['- None']),
  ].filter((line) => line !== undefined);

  const text = textLines.join('\n');

  // HTML body
  const renderActionListHtml = (items: typeof actionItems, includeOwner: boolean): string => {
    if (items.length === 0) {
      return '<p style="color:#64748b;margin:6px 0;">None</p>';
    }
    return `<ul style="padding-left:20px;margin:8px 0;">${items
      .map((item) => {
        const ownerPrefix = includeOwner ? `<strong>${escapeHtml(item.ownerName)}:</strong> ` : '';
        const due = item.dueHint
          ? ` <span style="color:#475569;font-size:12px;">(Due: ${escapeHtml(item.dueHint)})</span>`
          : '';
        return `<li style="margin:4px 0;">${ownerPrefix}${escapeHtml(item.title)}${due}</li>`;
      })
      .join('')}</ul>`;
  };

  const topicsHtml =
    summary.topicsJson.length === 0
      ? '<p style="color:#64748b;margin:6px 0;">None recorded</p>'
      : `<ul style="padding-left:20px;margin:8px 0;">${summary.topicsJson
          .map((topic) => {
            const ts = formatTimestampMs(topic.timestampMs);
            const badge = ts
              ? `<code style="background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px;">${escapeHtml(ts)}</code> `
              : '';
            return `<li style="margin:6px 0;">${badge}<strong>${escapeHtml(topic.title)}:</strong> ${escapeHtml(topic.summary)}</li>`;
          })
          .join('')}</ul>`;

  const decisionsHtml =
    summary.decisionsJson.length === 0
      ? '<p style="color:#64748b;margin:6px 0;">No formal decisions recorded</p>'
      : `<ul style="padding-left:20px;margin:8px 0;">${summary.decisionsJson
          .map((d) => {
            const ts = formatTimestampMs(d.timestampMs);
            const badge = ts
              ? `<code style="background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px;">${escapeHtml(ts)}</code> `
              : '';
            const owner = d.owner
              ? ` <span style="color:#475569;">(${escapeHtml(d.owner)})</span>`
              : '';
            return `<li style="margin:4px 0;">${badge}${escapeHtml(d.summary)}${owner}</li>`;
          })
          .join('')}</ul>`;

  const turnsHtml =
    spokenTurns.length === 0
      ? '<p style="color:#64748b;margin:6px 0;">Agent stayed silent for this meeting.</p>'
      : `<ul style="padding-left:20px;margin:8px 0;">${spokenTurns
          .map(
            (turn) =>
              `<li style="margin:6px 0;"><span style="background:#eef2ff;color:#3730a3;padding:1px 6px;border-radius:4px;font-size:12px;">${escapeHtml(turn.status)} · ${escapeHtml(turn.channel)} · ${turn.citedChunkIds.length} citation(s)</span> ${escapeHtml(turn.spokenText ?? '(silent)')}</li>`,
          )
          .join('')}</ul>`;

  const deferredHtml =
    summary.deferredQuestionsJson.length === 0
      ? '<p style="color:#64748b;margin:6px 0;">None</p>'
      : `<ul style="padding-left:20px;margin:8px 0;">${summary.deferredQuestionsJson
          .map((q) => {
            const ts = formatTimestampMs(q.timestampMs);
            const badge = ts
              ? `<code style="background:#fef3c7;padding:1px 5px;border-radius:4px;font-size:12px;">${escapeHtml(ts)}</code> `
              : '';
            const by = q.askedBy
              ? ` <span style="color:#475569;">(Asked by ${escapeHtml(q.askedBy)})</span>`
              : '';
            return `<li style="margin:4px 0;">${badge}${escapeHtml(q.question)}${by}</li>`;
          })
          .join('')}</ul>`;

  const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:680px;margin:0 auto;padding:24px;">
  <h1 style="font-size:20px;margin:0 0 6px;">${escapeHtml(meeting.title)}</h1>
  <p style="color:#64748b;font-size:13px;margin:0 0 18px;">
    ${escapeHtml(startIso)} &bull;
    <a href="${escapeHtml(safeDashboardHref)}" style="color:#2563eb;">Open in Pikapi Hub</a>
  </p>

  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;margin-bottom:18px;">
    <h2 style="font-size:14px;text-transform:uppercase;color:#475569;margin:0 0 6px;">TL;DR</h2>
    <p style="margin:0;">${escapeHtml(summary.tldr || 'No summary generated.')}</p>
  </div>

  <h2 style="font-size:16px;margin:18px 0 6px;">Topics Discussed</h2>
  ${topicsHtml}

  <h2 style="font-size:16px;margin:18px 0 6px;">Decisions</h2>
  ${decisionsHtml}

  <h2 style="font-size:16px;margin:18px 0 6px;">Action Items for Kunal</h2>
  ${renderActionListHtml(kunalItems, false)}

  <h2 style="font-size:16px;margin:18px 0 6px;">Team Action Items</h2>
  ${renderActionListHtml(teamItems, true)}

  <h2 style="font-size:16px;margin:18px 0 6px;">Agent Reply Audit</h2>
  ${turnsHtml}

  <h2 style="font-size:16px;margin:18px 0 6px;">Deferred Follow-Ups</h2>
  ${deferredHtml}
</body>
</html>`;

  return { subject, html, text };
}

export function renderAuthExpiredAlertEmail(input: SendAuthExpiredAlertInput): RenderedEmail {
  const startIso = safeIsoDate(input.nextMeetingStart);
  const subject = sanitizeSubject(
    `[Pikapi Action Required] Delegate Auth Expired Before "${input.nextMeetingTitle}"`,
  );
  const safeReauthHref = sanitizeHttpUrl(input.reauthUrl);

  const text = [
    `URGENT: Google delegate authentication expired for ${input.delegateEmail}.`,
    '',
    `Upcoming meeting: ${input.nextMeetingTitle}`,
    `Scheduled start: ${startIso}`,
    '',
    `Re-authenticate immediately so Pikapi can join your call:`,
    input.reauthUrl,
  ].join('\n');

  const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:600px;margin:0 auto;padding:24px;">
  <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:16px;">
    <h1 style="font-size:18px;color:#991b1b;margin:0 0 8px;">Delegate Authentication Expired</h1>
    <p style="margin:0 0 12px;">
      The Google session for <strong>${escapeHtml(input.delegateEmail)}</strong> failed its pre-flight check before:
    </p>
    <p style="margin:0 0 14px;">
      <strong>${escapeHtml(input.nextMeetingTitle)}</strong><br/>
      <span style="color:#475569;font-size:13px;">Starts: ${escapeHtml(startIso)}</span>
    </p>
    <a href="${escapeHtml(safeReauthHref)}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:6px;font-weight:600;">
      Re-authenticate Now
    </a>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

export function renderLobbyAlertEmail(input: SendLobbyAlertInput): RenderedEmail {
  const statusCopy: Record<LobbyAlertStatus, { headline: string; detail: string; subjectTag: string }> = {
    waiting_2m: {
      subjectTag: 'Waiting in Lobby (2m+)',
      headline: 'Pikapi delegate is waiting in the Google Meet lobby',
      detail: 'The delegate has been waiting in the lobby for over 2 minutes and may need host admission.',
    },
    timeout_5m: {
      subjectTag: 'Lobby Timeout (5m)',
      headline: 'Pikapi delegate timed out waiting in lobby',
      detail: 'No host admitted the delegate within 5 minutes, so the bot exited cleanly.',
    },
    denied: {
      subjectTag: 'Entry Denied',
      headline: 'Pikapi delegate was denied entry to Google Meet',
      detail: 'Someone in the meeting denied the delegate admission request.',
    },
  };

  const info = statusCopy[input.status];
  const subject = sanitizeSubject(`[Pikapi Alert] ${info.subjectTag}: ${input.meetingTitle}`);
  const safeMeetHref = sanitizeHttpUrl(input.meetUrl);
  const safeDashboardHref = sanitizeHttpUrl(input.dashboardUrl);

  const text = [
    info.headline,
    '',
    `Meeting: ${input.meetingTitle}`,
    `Meet URL: ${input.meetUrl}`,
    `Status: ${input.status}`,
    '',
    info.detail,
    '',
    `Open Pikapi Dashboard: ${input.dashboardUrl}`,
  ].join('\n');

  const html = `<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:600px;margin:0 auto;padding:24px;">
  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:16px;">
    <h1 style="font-size:18px;color:#92400e;margin:0 0 8px;">${escapeHtml(info.headline)}</h1>
    <p style="margin:0 0 10px;"><strong>${escapeHtml(input.meetingTitle)}</strong></p>
    <p style="margin:0 0 12px;">${escapeHtml(info.detail)}</p>
    <p style="margin:0 0 14px;font-size:13px;">
      Meet link: <a href="${escapeHtml(safeMeetHref)}" style="color:#2563eb;">${escapeHtml(input.meetUrl)}</a>
    </p>
    <a href="${escapeHtml(safeDashboardHref)}" style="display:inline-block;background:#d97706;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:6px;font-weight:600;">
      Open Dashboard
    </a>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

export interface WorkspaceEmailerDeps {
  gmailClient: Pick<GoogleGmailClient, 'sendRawEmail'>;
  logger?: Logger;
}

export class WorkspaceEmailer {
  private readonly gmailClient: WorkspaceEmailerDeps['gmailClient'];
  private readonly logger: Logger | undefined;

  constructor(deps: WorkspaceEmailerDeps) {
    this.gmailClient = deps.gmailClient;
    this.logger = deps.logger;
  }

  async sendPostCallRecap(input: SendPostCallRecapInput): Promise<SendRawEmailResponse> {
    const rendered = renderPostCallRecapEmail(input);
    const res = await this.gmailClient.sendRawEmail({
      to: input.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    this.logger?.info(
      { meetingId: input.meeting.id, to: input.to, gmailMessageId: res.id },
      'Sent post-call recap email via Gmail',
    );
    return res;
  }

  async sendAuthExpiredAlert(input: SendAuthExpiredAlertInput): Promise<SendRawEmailResponse> {
    const rendered = renderAuthExpiredAlertEmail(input);
    const res = await this.gmailClient.sendRawEmail({
      to: input.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    this.logger?.warn(
      { to: input.to, delegateEmail: input.delegateEmail, gmailMessageId: res.id },
      'Sent delegate auth-expired alert email via Gmail',
    );
    return res;
  }

  async sendLobbyAlert(input: SendLobbyAlertInput): Promise<SendRawEmailResponse> {
    const rendered = renderLobbyAlertEmail(input);
    const res = await this.gmailClient.sendRawEmail({
      to: input.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
    this.logger?.warn(
      { to: input.to, meetingTitle: input.meetingTitle, status: input.status, gmailMessageId: res.id },
      'Sent Meet lobby alert email via Gmail',
    );
    return res;
  }
}
