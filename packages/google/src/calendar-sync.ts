import { createHash, timingSafeEqual } from 'node:crypto';
import type { Logger, MeetingAttendee } from '@pikapi/core';
import type { MeetingRepository, MeetingRow, PersonaProfileRepository } from '@pikapi/db';
import type { GoogleCalendarAttendee, GoogleCalendarClient, GoogleCalendarEvent } from './clients.js';
import { GoogleApiError, GoogleNeedsAuthError } from './errors.js';
import type { MeetingScheduler, ReconcileMeetingsResult } from './scheduler.js';

const MEET_URL_EXACT_REGEX = /^https:\/\/meet\.google\.com\/[a-z0-9-]+(?:[/?#][^\s<>)"']*)?$/i;
const MEET_URL_EMBEDDED_REGEX =
  /https:\/\/meet\.google\.com\/(?:lookup\/)?[a-z]{3,}-[a-z0-9-]+(?:-[a-z0-9-]+)*(?:[/?#][^\s<>)"',.]*)?/i;

function normalizeMeetUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[.,;)>'"]+$/, '');
  if (!trimmed) return null;
  if (MEET_URL_EXACT_REGEX.test(trimmed)) {
    return trimmed;
  }
  const match = MEET_URL_EMBEDDED_REGEX.exec(trimmed);
  return match?.[0] ? match[0].replace(/[.,;)>'"]+$/, '') : null;
}

export function extractMeetUrl(event: GoogleCalendarEvent): string | null {
  const fromHangout = normalizeMeetUrl(event.hangoutLink);
  if (fromHangout) {
    return fromHangout;
  }

  if (Array.isArray(event.conferenceData?.entryPoints)) {
    for (const ep of event.conferenceData.entryPoints) {
      if ((ep?.entryPointType ?? '').toLowerCase() === 'video') {
        const fromEp = normalizeMeetUrl(ep.uri);
        if (fromEp) {
          return fromEp;
        }
      }
    }
  }

  const fromLocation = normalizeMeetUrl(event.location);
  if (fromLocation) {
    return fromLocation;
  }

  const fromDescription = normalizeMeetUrl(event.description);
  if (fromDescription) {
    return fromDescription;
  }

  return null;
}

export interface CalendarWebhookVerificationInput {
  headers: Record<string, string | string[] | undefined>;
  expectedToken?: string | null;
  expectedChannelId?: string | null;
  /**
   * When true (default), missing/empty `expectedToken` fails closed rather than
   * accepting unauthenticated webhook POSTs.
   */
  requireToken?: boolean;
}

export interface CalendarWebhookVerificationResult {
  valid: boolean;
  reason?: string;
  channelId?: string;
  resourceState?: string;
  resourceId?: string;
  messageNumber?: string;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return value;
  }
  return undefined;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Verifies Google Calendar push notification (webhook) headers using constant-time
 * comparison on `x-goog-channel-token` and optional `x-goog-channel-id`.
 * Fails closed by default when `expectedToken` is unset.
 */
export function verifyCalendarWebhookHeaders(
  input: CalendarWebhookVerificationInput,
): CalendarWebhookVerificationResult {
  const channelId = getHeaderCaseInsensitive(input.headers, 'x-goog-channel-id')?.trim();
  const channelToken = getHeaderCaseInsensitive(input.headers, 'x-goog-channel-token');
  const resourceState = getHeaderCaseInsensitive(input.headers, 'x-goog-resource-state')?.trim();
  const resourceId = getHeaderCaseInsensitive(input.headers, 'x-goog-resource-id')?.trim();
  const messageNumber = getHeaderCaseInsensitive(input.headers, 'x-goog-message-number')?.trim();

  const meta = {
    ...(channelId ? { channelId } : {}),
    ...(resourceState ? { resourceState } : {}),
    ...(resourceId ? { resourceId } : {}),
    ...(messageNumber ? { messageNumber } : {}),
  };

  const requireToken = input.requireToken ?? true;
  const expectedToken = input.expectedToken?.trim() ?? '';

  if (requireToken && !expectedToken) {
    return { valid: false, reason: 'webhook_token_not_configured', ...meta };
  }

  if (expectedToken) {
    if (!channelToken || !constantTimeStringEqual(channelToken, expectedToken)) {
      return { valid: false, reason: 'invalid_channel_token', ...meta };
    }
  }

  const expectedChannelId = input.expectedChannelId?.trim() ?? '';
  if (expectedChannelId) {
    if (!channelId || !constantTimeStringEqual(channelId, expectedChannelId)) {
      return { valid: false, reason: 'invalid_channel_id', ...meta };
    }
  }

  if (!resourceState) {
    return { valid: false, reason: 'missing_resource_state', ...meta };
  }

  return { valid: true, ...meta };
}

function parseEventDate(value?: { dateTime?: string; date?: string }): Date | null {
  if (!value) return null;
  const raw = value.dateTime ?? value.date;
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toMeetingAttendees(attendees: GoogleCalendarAttendee[] | undefined): MeetingAttendee[] {
  if (!Array.isArray(attendees)) return [];
  const mapped: MeetingAttendee[] = [];
  for (const a of attendees) {
    if (!a || typeof a.email !== 'string' || !a.email.includes('@')) continue;
    mapped.push({
      email: a.email.trim(),
      ...(a.displayName ? { name: a.displayName } : {}),
      ...(a.responseStatus ? { responseStatus: a.responseStatus } : {}),
    });
  }
  return mapped;
}

function isEventModifiableForInvite(event: GoogleCalendarEvent): boolean {
  if (event.organizer?.self === true || event.creator?.self === true) {
    return true;
  }
  if (event.guestsCanInviteOthers === false) {
    return false;
  }
  return true;
}

function hasAttendeeEmail(attendees: readonly GoogleCalendarAttendee[] | undefined, email: string): boolean {
  if (!attendees) return false;
  const target = email.trim().toLowerCase();
  return attendees.some(
    (a) => typeof a?.email === 'string' && a.email.trim().toLowerCase() === target,
  );
}

export interface CalendarSyncServiceDeps {
  calendarClient: Pick<GoogleCalendarClient, 'listAllEvents' | 'patchEventAttendees'>;
  meetingRepo: Pick<
    MeetingRepository,
    'findByCalendarEventId' | 'upsertFromCalendar' | 'updateSettings' | 'listUpcoming'
  >;
  personaRepo: Pick<PersonaProfileRepository, 'findByUserId'>;
  scheduler?: Pick<MeetingScheduler, 'reconcileMeetings'>;
  logger?: Logger;
  windowDays?: number;
  now?: () => Date;
}

export interface SyncUserCalendarInput {
  userId: string;
  delegateEmail?: string;
  calendarId?: string;
  timeMin?: Date;
  timeMax?: Date;
  seriesAutoJoinRules?: Record<string, boolean>;
  includeEventsWithoutMeetUrl?: boolean;
}

export interface SyncUserCalendarResult {
  syncedCount: number;
  createdCount: number;
  updatedCount: number;
  cancelledCount: number;
  delegateInvitedCount: number;
  delegateInviteWarnings: number;
  failedCount?: number;
  meetings: MeetingRow[];
  scheduling?: ReconcileMeetingsResult;
}

export class CalendarSyncService {
  private readonly calendarClient: CalendarSyncServiceDeps['calendarClient'];
  private readonly meetingRepo: CalendarSyncServiceDeps['meetingRepo'];
  private readonly personaRepo: CalendarSyncServiceDeps['personaRepo'];
  private readonly scheduler: CalendarSyncServiceDeps['scheduler'];
  private readonly logger: Logger | undefined;
  private readonly windowDays: number;
  private readonly now: () => Date;

  constructor(deps: CalendarSyncServiceDeps) {
    this.calendarClient = deps.calendarClient;
    this.meetingRepo = deps.meetingRepo;
    this.personaRepo = deps.personaRepo;
    this.scheduler = deps.scheduler;
    this.logger = deps.logger;
    this.windowDays = deps.windowDays ?? 7;
    this.now = deps.now ?? (() => new Date());
  }

  async syncUserCalendar(input: SyncUserCalendarInput): Promise<SyncUserCalendarResult> {
    const currentNow = this.now();
    const timeMin = input.timeMin ?? currentNow;
    const timeMax =
      input.timeMax ?? new Date(timeMin.getTime() + this.windowDays * 24 * 60 * 60 * 1000);
    const calendarId = input.calendarId ?? 'primary';

    const persona = await this.personaRepo.findByUserId(input.userId);
    const defaultAutoJoin = persona?.dailyAutoJoinDefault ?? true;

    const events = await this.calendarClient.listAllEvents({
      calendarId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      showDeleted: false,
    });

    const syncedMeetings: MeetingRow[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    let cancelledCount = 0;
    let delegateInvitedCount = 0;
    let delegateInviteWarnings = 0;
    let failedCount = 0;

    for (const event of events) {
      if (!event?.id) continue;

      try {
        const existing = await this.meetingRepo.findByCalendarEventId(event.id);

        if (event.status === 'cancelled') {
          if (existing) {
            const updated = await this.meetingRepo.updateSettings({
              id: existing.id,
              skipToday: true,
            });
            syncedMeetings.push(updated);
            cancelledCount++;
          }
          continue;
        }

        const scheduledStart = parseEventDate(event.start);
        const scheduledEnd = parseEventDate(event.end);
        if (!scheduledStart || !scheduledEnd) {
          continue;
        }

        const meetUrl = extractMeetUrl(event);
        if (!meetUrl && !input.includeEventsWithoutMeetUrl && !existing) {
          continue;
        }

        const seriesRule = event.recurringEventId
          ? input.seriesAutoJoinRules?.[event.recurringEventId]
          : undefined;
        const initialAutoJoin = seriesRule ?? defaultAutoJoin;
        const effectiveAutoJoin = existing ? existing.autoJoin : initialAutoJoin;
        const effectiveSkipToday = existing ? existing.skipToday : false;

        let effectiveAttendees = Array.isArray(event.attendees) ? event.attendees : [];

        if (
          effectiveAutoJoin &&
          !effectiveSkipToday &&
          meetUrl &&
          input.delegateEmail &&
          !hasAttendeeEmail(effectiveAttendees, input.delegateEmail)
        ) {
          if (isEventModifiableForInvite(event)) {
            try {
              const patchRes = await this.calendarClient.patchEventAttendees({
                calendarId,
                eventId: event.id,
                addEmail: input.delegateEmail,
                existingAttendees: effectiveAttendees,
              });
              if (patchRes.patched) {
                delegateInvitedCount++;
              }
              if (patchRes.event.attendees) {
                effectiveAttendees = patchRes.event.attendees;
              } else if (patchRes.patched) {
                effectiveAttendees = [...effectiveAttendees, { email: input.delegateEmail }];
              }
            } catch (err) {
              if (err instanceof GoogleNeedsAuthError) {
                throw err;
              }
              if (
                err instanceof GoogleApiError &&
                (err.status === 403 || err.status === 404 || err.status === 400)
              ) {
                delegateInviteWarnings++;
                this.logger?.warn(
                  {
                    userId: input.userId,
                    calendarEventId: event.id,
                    delegateEmail: input.delegateEmail,
                    status: err.status,
                  },
                  'Unable to auto-invite delegate email to Calendar event; continuing sync',
                );
              } else {
                throw err;
              }
            }
          } else {
            delegateInviteWarnings++;
            this.logger?.warn(
              {
                userId: input.userId,
                calendarEventId: event.id,
                delegateEmail: input.delegateEmail,
              },
              'Calendar event does not permit guests to invite others; skipping delegate invite',
            );
          }
        }

        const upserted = await this.meetingRepo.upsertFromCalendar({
          userId: input.userId,
          calendarEventId: event.id,
          meetUrl,
          title: event.summary?.trim() || 'Untitled Meeting',
          description: event.description ?? null,
          attendeesJson: toMeetingAttendees(effectiveAttendees),
          scheduledStart,
          scheduledEnd,
          autoJoin: initialAutoJoin,
        });

        if (existing) {
          updatedCount++;
        } else {
          createdCount++;
        }
        syncedMeetings.push(upserted);
      } catch (err) {
        if (err instanceof GoogleNeedsAuthError) {
          throw err;
        }
        failedCount++;
        this.logger?.warn(
          {
            userId: input.userId,
            calendarEventId: event.id,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Failed to sync individual Calendar event; continuing with remaining events',
        );
      }
    }

    let scheduling: ReconcileMeetingsResult | undefined;
    if (this.scheduler) {
      const upcoming = await this.meetingRepo.listUpcoming(input.userId, currentNow);
      const toReconcileMap = new Map<string, MeetingRow>();
      for (const m of upcoming) {
        toReconcileMap.set(m.id, m);
      }
      for (const m of syncedMeetings) {
        toReconcileMap.set(m.id, m);
      }
      scheduling = await this.scheduler.reconcileMeetings([...toReconcileMap.values()]);
    }

    return {
      syncedCount: syncedMeetings.length,
      createdCount,
      updatedCount,
      cancelledCount,
      delegateInvitedCount,
      delegateInviteWarnings,
      ...(failedCount > 0 ? { failedCount } : {}),
      meetings: syncedMeetings,
      ...(scheduling ? { scheduling } : {}),
    };
  }
}
