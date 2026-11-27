export const BOT_JOIN_QUEUE_NAME = 'pikapi-meet-bot';
export const POST_CALL_QUEUE_NAME = 'pikapi-post-call';

export const DELEGATE_HEALTH_REDIS_KEY = 'pikapi:delegate:health';
export const DELEGATE_REAUTH_REDIS_KEY = 'pikapi:delegate:reauth';

export function meetingEventsChannel(meetingId: string): string {
  return `pikapi:meeting:${meetingId}:events`;
}

export function meetingCommandsChannel(meetingId: string): string {
  return `pikapi:meeting:${meetingId}:commands`;
}

export function meetingLockKey(meetingId: string): string {
  return `pikapi:lock:meeting:${meetingId}`;
}

export function buildIntroAnnouncement(ownerName = 'Kunal'): string {
  return `Joining on behalf of ${ownerName} — listening silently and taking notes. Address me directly if you need an update from ${ownerName}.`;
}
