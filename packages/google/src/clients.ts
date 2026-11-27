import { randomBytes } from 'node:crypto';
import type { Logger } from '@pikapi/core';
import { GoogleApiError, GoogleNeedsAuthError } from './errors.js';
import type { FetchLike } from './oauth.js';

export const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
export const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1';
export const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

const DEFAULT_GOOGLE_API_TIMEOUT_MS = 20_000;
const DEFAULT_GOOGLE_API_MAX_RETRIES = 2;
const DEFAULT_GOOGLE_API_RETRY_BASE_MS = 250;
const DEFAULT_GOOGLE_API_MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_CALENDAR_MAX_PAGES = 20;
const DEFAULT_MAX_HTML_INPUT_CHARS = 1_000_000;
const DEFAULT_MAX_DRIVE_EXPORT_CHARS = 500_000;
const MAX_MIME_RECURSION_DEPTH = 20;

export interface GoogleClientConfig {
  getAccessToken: () => Promise<string>;
  onUnauthorized?: () => Promise<string | null>;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  logger?: Logger;
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined | string[]>;
  body?: unknown;
  headers?: Record<string, string>;
  responseType?: 'json' | 'text';
  retryNetworkErrors?: boolean;
}

function isRetryableGoogleStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfterMs(headers: Headers, maxDelayMs: number): number | null {
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(maxDelayMs, delta) : 0;
  }
  return null;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function parseResponseBody(response: Response, responseType: 'json' | 'text'): Promise<unknown> {
  const text = await response.text();
  if (responseType === 'text') {
    return text;
  }
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text };
  }
}

function extractGoogleErrorInfo(body: unknown): { message?: string; code?: string } {
  if (!body || typeof body !== 'object') {
    return {};
  }
  const obj = body as Record<string, unknown>;
  const errObj = obj['error'];
  if (errObj && typeof errObj === 'object') {
    const errRecord = errObj as Record<string, unknown>;
    const msg = typeof errRecord['message'] === 'string' ? errRecord['message'] : undefined;
    const status = typeof errRecord['status'] === 'string' ? errRecord['status'] : undefined;
    return { message: msg, code: status };
  }
  if (typeof errObj === 'string') {
    return { message: errObj, code: errObj };
  }
  return {};
}

class GoogleHttpBase {
  protected readonly getAccessToken: () => Promise<string>;
  protected readonly onUnauthorized: (() => Promise<string | null>) | undefined;
  protected readonly fetchFn: FetchLike;
  protected readonly timeoutMs: number;
  protected readonly maxRetries: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly maxRetryDelayMs: number;
  protected readonly logger: Logger | undefined;

  constructor(config: GoogleClientConfig) {
    this.getAccessToken = config.getAccessToken;
    this.onUnauthorized = config.onUnauthorized;
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = Math.max(100, config.timeoutMs ?? DEFAULT_GOOGLE_API_TIMEOUT_MS);
    this.maxRetries = Math.max(0, config.maxRetries ?? DEFAULT_GOOGLE_API_MAX_RETRIES);
    this.retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? DEFAULT_GOOGLE_API_RETRY_BASE_MS);
    this.maxRetryDelayMs = Math.max(
      this.retryBaseDelayMs,
      config.maxRetryDelayMs ?? DEFAULT_GOOGLE_API_MAX_RETRY_DELAY_MS,
    );
    this.logger = config.logger;
  }

  protected async request<T>(urlBase: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${urlBase}${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            url.searchParams.append(key, item);
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const method = (options.method ?? 'GET').toUpperCase();
    const allowNetworkRetry = options.retryNetworkErrors ?? method !== 'POST';
    const responseType = options.responseType ?? 'json';

    const executeOnce = async (token: string): Promise<{ response: Response; body: unknown }> => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        ...(options.headers ?? {}),
      };
      let bodyStr: string | undefined;
      if (options.body !== undefined) {
        headers['content-type'] = headers['content-type'] ?? 'application/json';
        bodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      timer.unref?.();

      try {
        const response = await this.fetchFn(url.toString(), {
          method,
          headers,
          body: bodyStr,
          signal: controller.signal,
        });
        const body = await parseResponseBody(
          response,
          response.ok ? responseType : 'json',
        );
        return { response, body };
      } catch (err) {
        if (timedOut) {
          throw new GoogleApiError(
            `Google API ${method} ${url.pathname} timed out after ${this.timeoutMs}ms`,
            {
              status: 504,
              endpoint: url.pathname,
              googleErrorCode: 'TIMEOUT',
              cause: err,
            },
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    };

    let token = await this.getAccessToken();
    let refreshedOnce = false;
    let attempt = 0;

    while (true) {
      let result: { response: Response; body: unknown };
      try {
        result = await executeOnce(token);
      } catch (err) {
        if (!allowNetworkRetry || attempt >= this.maxRetries) {
          if (err instanceof GoogleApiError || err instanceof GoogleNeedsAuthError) {
            throw err;
          }
          throw new GoogleApiError(
            `Google API ${method} ${url.pathname} network error: ${err instanceof Error ? err.message : 'Unknown error'}`,
            {
              status: 503,
              endpoint: url.pathname,
              googleErrorCode: 'NETWORK_ERROR',
              cause: err,
            },
          );
        }
        const backoffMs = Math.min(
          this.maxRetryDelayMs,
          this.retryBaseDelayMs * Math.pow(2, attempt),
        );
        attempt++;
        this.logger?.warn(
          { method, endpoint: url.pathname, attempt, backoffMs },
          'Retrying Google API request after network/timeout failure',
        );
        await sleep(backoffMs);
        continue;
      }

      const { response, body } = result;

      if (response.status === 401 && this.onUnauthorized && !refreshedOnce) {
        refreshedOnce = true;
        const refreshedToken = await this.onUnauthorized();
        if (refreshedToken) {
          token = refreshedToken;
          continue;
        }
      }

      if (response.ok) {
        return body as T;
      }

      if (isRetryableGoogleStatus(response.status) && attempt < this.maxRetries) {
        const retryAfterMs = parseRetryAfterMs(response.headers, this.maxRetryDelayMs);
        const backoffMs =
          retryAfterMs ??
          Math.min(this.maxRetryDelayMs, this.retryBaseDelayMs * Math.pow(2, attempt));
        attempt++;
        this.logger?.warn(
          { method, endpoint: url.pathname, status: response.status, attempt, backoffMs },
          'Retrying Google API request after transient HTTP status',
        );
        await sleep(backoffMs);
        continue;
      }

      const info = extractGoogleErrorInfo(body);
      if (response.status === 401) {
        throw new GoogleNeedsAuthError(
          info.message ?? `Google API authentication failed on ${url.pathname}`,
          { reason: info.code ?? 'http_401' },
        );
      }

      throw new GoogleApiError(
        `Google API ${method} ${url.pathname} failed (${response.status}): ${info.message ?? response.statusText}`,
        {
          status: response.status,
          endpoint: url.pathname,
          googleErrorCode: info.code,
          responseBody: body,
        },
      );
    }
  }
}

// =============================================================================
// Google Calendar Client
// =============================================================================

export interface GoogleCalendarAttendee {
  email: string;
  displayName?: string;
  responseStatus?: string;
  optional?: boolean;
  organizer?: boolean;
  self?: boolean;
}

export interface GoogleCalendarEntryPoint {
  entryPointType?: string;
  uri?: string;
  label?: string;
}

export interface GoogleCalendarEvent {
  id: string;
  status?: 'confirmed' | 'tentative' | 'cancelled' | (string & {});
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  recurringEventId?: string;
  hangoutLink?: string;
  conferenceData?: {
    conferenceId?: string;
    conferenceSolution?: {
      name?: string;
      key?: { type?: string };
    };
    entryPoints?: GoogleCalendarEntryPoint[];
  };
  start?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  end?: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  organizer?: {
    email?: string;
    displayName?: string;
    self?: boolean;
  };
  creator?: {
    email?: string;
    displayName?: string;
    self?: boolean;
  };
  attendees?: GoogleCalendarAttendee[];
  guestsCanModify?: boolean;
  guestsCanInviteOthers?: boolean;
}

export interface ListCalendarEventsParams {
  calendarId?: string;
  timeMin?: Date | string;
  timeMax?: Date | string;
  singleEvents?: boolean;
  orderBy?: 'startTime' | 'updated';
  maxResults?: number;
  pageToken?: string;
  showDeleted?: boolean;
}

export interface ListCalendarEventsResponse {
  items: GoogleCalendarEvent[];
  nextPageToken?: string;
  summary?: string;
  timeZone?: string;
}

export interface PatchEventAttendeesParams {
  calendarId?: string;
  eventId: string;
  addEmail: string;
  existingAttendees?: GoogleCalendarAttendee[];
  sendUpdates?: 'all' | 'externalOnly' | 'none';
}

export interface WatchEventsParams {
  calendarId?: string;
  channelId: string;
  webhookUrl: string;
  channelToken?: string;
  ttlSeconds?: number;
}

export interface WatchEventsResponse {
  id: string;
  resourceId: string;
  resourceUri?: string;
  expiration?: string;
}

export class GoogleCalendarClient extends GoogleHttpBase {
  async listEvents(params: ListCalendarEventsParams = {}): Promise<ListCalendarEventsResponse> {
    const calendarId = encodeURIComponent(params.calendarId ?? 'primary');
    const singleEvents = params.singleEvents ?? true;
    const orderBy = params.orderBy ?? (singleEvents ? 'startTime' : undefined);

    const raw = await this.request<Partial<ListCalendarEventsResponse>>(
      CALENDAR_API_BASE,
      `/calendars/${calendarId}/events`,
      {
        query: {
          singleEvents,
          orderBy,
          timeMin:
            params.timeMin instanceof Date ? params.timeMin.toISOString() : params.timeMin,
          timeMax:
            params.timeMax instanceof Date ? params.timeMax.toISOString() : params.timeMax,
          maxResults: params.maxResults ?? 250,
          pageToken: params.pageToken,
          showDeleted: params.showDeleted,
        },
      },
    );

    return {
      items: Array.isArray(raw?.items) ? raw.items : [],
      nextPageToken: raw?.nextPageToken,
      summary: raw?.summary,
      timeZone: raw?.timeZone,
    };
  }

  async listAllEvents(
    params: Omit<ListCalendarEventsParams, 'pageToken'> & { maxPages?: number } = {},
  ): Promise<GoogleCalendarEvent[]> {
    const { maxPages: rawMaxPages, ...listParams } = params;
    const maxPages = Math.max(1, rawMaxPages ?? DEFAULT_CALENDAR_MAX_PAGES);
    const all: GoogleCalendarEvent[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let pageCount = 0;

    do {
      const page = await this.listEvents({ ...listParams, pageToken });
      all.push(...page.items);
      pageCount++;

      const nextToken = page.nextPageToken;
      if (!nextToken || seenTokens.has(nextToken) || pageCount >= maxPages) {
        if (nextToken && pageCount >= maxPages) {
          this.logger?.warn(
            { maxPages, fetchedEvents: all.length },
            'Google Calendar pagination hit maxPages cap; stopping pagination',
          );
        }
        break;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    } while (pageToken);

    return all;
  }

  async getEvent(eventId: string, calendarId = 'primary'): Promise<GoogleCalendarEvent> {
    return this.request<GoogleCalendarEvent>(
      CALENDAR_API_BASE,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
    );
  }

  async patchEventAttendees(
    params: PatchEventAttendeesParams,
  ): Promise<{ patched: boolean; event: GoogleCalendarEvent }> {
    const calendarId = params.calendarId ?? 'primary';
    let currentAttendees = params.existingAttendees;
    let currentEvent: GoogleCalendarEvent | undefined;

    if (!currentAttendees) {
      currentEvent = await this.getEvent(params.eventId, calendarId);
      currentAttendees = currentEvent.attendees ?? [];
    }

    const normalizedTarget = params.addEmail.trim().toLowerCase();
    const alreadyPresent = currentAttendees.some(
      (a) => typeof a?.email === 'string' && a.email.trim().toLowerCase() === normalizedTarget,
    );

    if (alreadyPresent) {
      return {
        patched: false,
        event: currentEvent ?? {
          id: params.eventId,
          attendees: currentAttendees,
        },
      };
    }

    const updatedAttendees: GoogleCalendarAttendee[] = [
      ...currentAttendees,
      { email: params.addEmail.trim() },
    ];

    const patchedEvent = await this.request<GoogleCalendarEvent>(
      CALENDAR_API_BASE,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(params.eventId)}`,
      {
        method: 'PATCH',
        query: {
          sendUpdates: params.sendUpdates ?? 'none',
        },
        body: {
          attendees: updatedAttendees,
        },
      },
    );

    return {
      patched: true,
      event: patchedEvent,
    };
  }

  async watchEvents(params: WatchEventsParams): Promise<WatchEventsResponse> {
    const calendarId = encodeURIComponent(params.calendarId ?? 'primary');
    const body: Record<string, unknown> = {
      id: params.channelId,
      type: 'web_hook',
      address: params.webhookUrl,
    };
    if (params.channelToken) {
      body['token'] = params.channelToken;
    }
    if (params.ttlSeconds !== undefined) {
      body['params'] = { ttl: String(params.ttlSeconds) };
    }

    return this.request<WatchEventsResponse>(
      CALENDAR_API_BASE,
      `/calendars/${calendarId}/events/watch`,
      {
        method: 'POST',
        body,
      },
    );
  }
}

// =============================================================================
// Google Gmail Client
// =============================================================================

export interface GmailMessageRef {
  id: string;
  threadId: string;
}

export interface ListGmailMessagesParams {
  q?: string;
  labelIds?: string[];
  maxResults?: number;
  pageToken?: string;
  includeSpamTrash?: boolean;
}

export interface ListGmailMessagesResponse {
  messages: GmailMessageRef[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    size?: number;
    data?: string;
    attachmentId?: string;
  };
  parts?: GmailMessagePart[];
}

export interface RawGmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailMessagePart;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  internalDate: string | undefined;
  subject: string;
  from: string;
  to: string;
  date: string;
  textBody: string;
  htmlBody: string;
}

export interface SendRawEmailParams {
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  from?: string;
  replyTo?: string;
  threadId?: string;
}

export interface SendRawEmailResponse {
  id: string;
  threadId: string;
  labelIds?: string[];
}

export function decodeBase64UrlUtf8(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '...')
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 32 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 32 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : ' ';
    });
}

export function stripHtmlToText(html: string): string {
  if (!html) return '';
  const bounded =
    html.length > DEFAULT_MAX_HTML_INPUT_CHARS
      ? html.slice(0, DEFAULT_MAX_HTML_INPUT_CHARS)
      : html;
  const stripped = bounded
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return decodeHtmlEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function isAttachmentPart(part: GmailMessagePart): boolean {
  if (typeof part.filename === 'string' && part.filename.trim().length > 0) {
    return true;
  }
  const disposition = getHeaderValue(part.headers, 'content-disposition').toLowerCase();
  if (disposition.startsWith('attachment')) {
    return true;
  }
  return Boolean(part.body?.attachmentId);
}

function collectMimeParts(
  part: GmailMessagePart | undefined,
  textParts: string[],
  htmlParts: string[],
  depth = 0,
): void {
  if (!part || depth > MAX_MIME_RECURSION_DEPTH) return;
  if (isAttachmentPart(part)) return;

  const mimeType = (part.mimeType ?? '').toLowerCase();

  if (part.body?.data) {
    const decoded = decodeBase64UrlUtf8(part.body.data);
    if (mimeType === 'text/plain') {
      textParts.push(decoded);
    } else if (mimeType === 'text/html') {
      htmlParts.push(decoded);
    } else if (!mimeType && !part.parts?.length) {
      textParts.push(decoded);
    }
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectMimeParts(child, textParts, htmlParts, depth + 1);
    }
  }
}

function getHeaderValue(headers: GmailHeader[] | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  const found = headers.find((h) => h.name.toLowerCase() === target);
  return found?.value ?? '';
}

function sanitizeMimeHeaderValue(value: string): string {
  // Strip CR, LF, NUL, and all ASCII control characters to prevent RFC 2822 header injection
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function sanitizeAddressHeader(value: string): string {
  // Reject injected header lines by truncating at first CR/LF/NUL if present, then strip control chars
  const firstLine = value.split(/[\r\n\0]/)[0] ?? '';
  return sanitizeMimeHeaderValue(firstLine);
}

function encodeMimeHeaderSubject(subject: string): string {
  const sanitized = sanitizeMimeHeaderValue(subject);
  if (/^[\x20-\x7E]*$/.test(sanitized)) {
    return sanitized;
  }
  const encoded = Buffer.from(sanitized, 'utf8').toString('base64');
  return `=?UTF-8?B?${encoded}?=`;
}

function wrapBase64Rfc2045(base64: string): string {
  if (base64.length <= 76) return base64;
  return base64.replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
}

export function buildRfc2822MimeMessage(params: SendRawEmailParams): string {
  const rawRecipients = Array.isArray(params.to) ? params.to : [params.to];
  const sanitizedRecipients = rawRecipients
    .map((addr) => sanitizeAddressHeader(addr))
    .filter(Boolean);

  if (sanitizedRecipients.length === 0) {
    throw new Error('At least one valid email recipient is required');
  }

  const toHeader = sanitizedRecipients.join(', ');
  const boundary = `----=_PikapiBoundary_${randomBytes(12).toString('hex')}`;

  const headers: string[] = [];
  if (params.from) {
    const cleanFrom = sanitizeAddressHeader(params.from);
    if (cleanFrom) {
      headers.push(`From: ${cleanFrom}`);
    }
  }
  headers.push(`To: ${toHeader}`);
  if (params.replyTo) {
    const cleanReplyTo = sanitizeAddressHeader(params.replyTo);
    if (cleanReplyTo) {
      headers.push(`Reply-To: ${cleanReplyTo}`);
    }
  }
  headers.push(`Subject: ${encodeMimeHeaderSubject(params.subject)}`);
  headers.push('MIME-Version: 1.0');
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);

  const textBase64 = wrapBase64Rfc2045(Buffer.from(params.text, 'utf8').toString('base64'));
  const htmlBase64 = wrapBase64Rfc2045(Buffer.from(params.html, 'utf8').toString('base64'));

  const lines = [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    textBase64,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    htmlBase64,
    '',
    `--${boundary}--`,
    '',
  ];

  return lines.join('\r\n');
}

export function parseRawGmailMessage(raw: RawGmailMessage): GmailMessage {
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  collectMimeParts(raw.payload, textParts, htmlParts);

  const htmlBody = htmlParts.join('\n').trim();
  const plainBody = textParts.join('\n').trim();
  const textBody = plainBody || stripHtmlToText(htmlBody) || (raw.snippet ?? '');

  const headers = raw.payload?.headers;
  return {
    id: raw.id,
    threadId: raw.threadId,
    labelIds: raw.labelIds ?? [],
    snippet: raw.snippet ?? '',
    internalDate: raw.internalDate,
    subject: getHeaderValue(headers, 'subject'),
    from: getHeaderValue(headers, 'from'),
    to: getHeaderValue(headers, 'to'),
    date: getHeaderValue(headers, 'date'),
    textBody,
    htmlBody,
  };
}

export class GoogleGmailClient extends GoogleHttpBase {
  async listMessages(params: ListGmailMessagesParams = {}): Promise<ListGmailMessagesResponse> {
    const raw = await this.request<Partial<ListGmailMessagesResponse>>(
      GMAIL_API_BASE,
      '/users/me/messages',
      {
        query: {
          q: params.q,
          labelIds: params.labelIds,
          maxResults: params.maxResults ?? 50,
          pageToken: params.pageToken,
          includeSpamTrash: params.includeSpamTrash,
        },
      },
    );

    return {
      messages: Array.isArray(raw?.messages) ? raw.messages : [],
      nextPageToken: raw?.nextPageToken,
      resultSizeEstimate: raw?.resultSizeEstimate,
    };
  }

  async getMessage(id: string): Promise<GmailMessage> {
    const raw = await this.request<RawGmailMessage>(
      GMAIL_API_BASE,
      `/users/me/messages/${encodeURIComponent(id)}`,
      {
        query: {
          format: 'full',
        },
      },
    );
    return parseRawGmailMessage(raw);
  }

  async getThread(threadId: string): Promise<{ id: string; messages: GmailMessage[] }> {
    const raw = await this.request<{ id: string; messages?: RawGmailMessage[] }>(
      GMAIL_API_BASE,
      `/users/me/threads/${encodeURIComponent(threadId)}`,
      {
        query: {
          format: 'full',
        },
      },
    );

    return {
      id: raw.id,
      messages: (raw.messages ?? []).map(parseRawGmailMessage),
    };
  }

  async sendRawEmail(params: SendRawEmailParams): Promise<SendRawEmailResponse> {
    const mime = buildRfc2822MimeMessage(params);
    const rawEncoded = Buffer.from(mime, 'utf8').toString('base64url');
    const body: Record<string, unknown> = { raw: rawEncoded };
    if (params.threadId) {
      body['threadId'] = params.threadId;
    }

    return this.request<SendRawEmailResponse>(GMAIL_API_BASE, '/users/me/messages/send', {
      method: 'POST',
      body,
    });
  }
}

// =============================================================================
// Google Drive Client
// =============================================================================

export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
export const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
export const GOOGLE_SLIDES_MIME = 'application/vnd.google-apps.presentation';

export interface GoogleDriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  parents?: string[];
  trashed?: boolean;
  webViewLink?: string;
}

export interface ListDriveFilesParams {
  q?: string;
  pageSize?: number;
  pageToken?: string;
  fields?: string;
  includeItemsFromAllDrives?: boolean;
  supportsAllDrives?: boolean;
}

export interface ListDriveFilesResponse {
  files: GoogleDriveFile[];
  nextPageToken?: string;
}

export class GoogleDriveClient extends GoogleHttpBase {
  async listFiles(params: ListDriveFilesParams = {}): Promise<ListDriveFilesResponse> {
    const raw = await this.request<Partial<ListDriveFilesResponse>>(DRIVE_API_BASE, '/files', {
      query: {
        q: params.q,
        pageSize: params.pageSize ?? 50,
        pageToken: params.pageToken,
        fields:
          params.fields ??
          'nextPageToken, files(id, name, mimeType, modifiedTime, parents, trashed, webViewLink)',
        includeItemsFromAllDrives: params.includeItemsFromAllDrives ?? true,
        supportsAllDrives: params.supportsAllDrives ?? true,
      },
    });

    return {
      files: Array.isArray(raw?.files) ? raw.files : [],
      nextPageToken: raw?.nextPageToken,
    };
  }

  async getFileMetadata(fileId: string): Promise<GoogleDriveFile> {
    return this.request<GoogleDriveFile>(DRIVE_API_BASE, `/files/${encodeURIComponent(fileId)}`, {
      query: {
        fields: 'id, name, mimeType, modifiedTime, parents, trashed, webViewLink',
        supportsAllDrives: true,
      },
    });
  }

  async exportFileText(
    fileId: string,
    mimeType: string,
    options: { maxChars?: number } = {},
  ): Promise<string> {
    const normalized = mimeType.toLowerCase();
    const maxChars = Math.max(1000, options.maxChars ?? DEFAULT_MAX_DRIVE_EXPORT_CHARS);

    let text: string;
    if (normalized === GOOGLE_DOC_MIME || normalized === GOOGLE_SLIDES_MIME) {
      text = await this.request<string>(
        DRIVE_API_BASE,
        `/files/${encodeURIComponent(fileId)}/export`,
        {
          query: { mimeType: 'text/plain' },
          responseType: 'text',
        },
      );
    } else if (normalized === GOOGLE_SHEET_MIME) {
      text = await this.request<string>(
        DRIVE_API_BASE,
        `/files/${encodeURIComponent(fileId)}/export`,
        {
          query: { mimeType: 'text/csv' },
          responseType: 'text',
        },
      );
    } else if (
      normalized.startsWith('text/') ||
      normalized === 'application/json' ||
      normalized === 'application/xml' ||
      normalized === 'application/javascript'
    ) {
      text = await this.request<string>(DRIVE_API_BASE, `/files/${encodeURIComponent(fileId)}`, {
        query: { alt: 'media', supportsAllDrives: true },
        responseType: 'text',
      });
    } else {
      throw new GoogleApiError(`Unsupported Drive file MIME type for text extraction: ${mimeType}`, {
        status: 415,
        endpoint: `/files/${fileId}`,
        googleErrorCode: 'UNSUPPORTED_MIME_TYPE',
      });
    }

    if (text.length > maxChars) {
      this.logger?.warn(
        { fileId, originalLength: text.length, maxChars },
        'Google Drive exported text exceeded size cap; truncating',
      );
      return text.slice(0, maxChars);
    }

    return text;
  }
}

