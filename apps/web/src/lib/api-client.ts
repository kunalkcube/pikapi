import type {
  ActionItem,
  ActionItemStatus,
  AuthSessionResponse,
  BotCommand,
  BotCommandPayload,
  CalendarSyncResponse,
  ContextDocumentItem,
  ContextSearchResponse,
  ContextSourceType,
  CorrectTurnResponse,
  DailyNoteResponse,
  DelegateHealthResponse,
  DryRunJobStatus,
  DryRunResult,
  GoogleConnectResponse,
  GoogleOAuthStatus,
  JoinMeetingResponse,
  JoinMeetNowInput,
  JoinMeetNowResponse,
  LoginResponse,
  MeetingDetailsResponse,
  MeetingListResponse,
  MeetingQAResponse,
  MeetingResponse,
  PatchMeetingSettingsInput,
  PersonaProfile,
  PersonaUpdateInput,
  ReAuthPortalStatus,
  RetryMeetingResponse,
  SensitivityLevel,
  SynthesizeMeetingResponse,
  WorkspaceAllowlistsResponse,
  WorkspaceContextSyncResponse,
} from './types';
import { sanitizeReturnPath } from './validation';

export const CSRF_COOKIE_NAME = 'pikapi_csrf';
export const CSRF_HEADER_NAME = 'X-CSRF-Token';

export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
const LONG_REQUEST_TIMEOUT_MS = 60_000;
const REAUTH_CONTROL_TIMEOUT_MS = 70_000;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_RETRY_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/logout']);

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export function readCsrfCookie(cookieString?: string): string | null {
  const source =
    cookieString ?? (typeof document !== 'undefined' ? document.cookie : '');
  if (!source) return null;

  const pairs = source.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key === CSRF_COOKIE_NAME) {
      const rawValue = pair.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

function buildNonJsonErrorMessage(status: number): string {
  switch (status) {
    case 502:
      return 'API gateway unavailable (502 Bad Gateway). Verify that pikapi-api is running.';
    case 503:
      return 'Pikapi service is temporarily unavailable (503). Please retry shortly.';
    case 504:
      return 'API gateway timed out (504 Gateway Timeout). Please retry.';
    default:
      return `Request failed with status ${status}`;
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  onUnauthorized?: () => void;
  defaultTimeoutMs?: number;
}

export class PikapiApiClient {
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private onUnauthorized?: () => void;
  private fallbackCsrfToken: string | null = null;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.onUnauthorized = options.onUnauthorized;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  public setOnUnauthorized(handler: (() => void) | undefined): void {
    this.onUnauthorized = handler;
  }

  private async refreshCsrfToken(signal?: AbortSignal): Promise<string | null> {
    try {
      const session = await this.request<AuthSessionResponse>('/api/auth/session', {
        skipAuthRedirect: true,
        signal,
        _csrfRetried: true,
      });
      if (session.csrfToken) {
        this.fallbackCsrfToken = session.csrfToken;
        return session.csrfToken;
      }
    } catch {
      // Ignore refresh failure; caller will surface the original 403 or session error
    }
    return readCsrfCookie() ?? this.fallbackCsrfToken;
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      skipAuthRedirect?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
      _csrfRetried?: boolean;
      _csrfOverride?: string | null;
    } = {},
  ): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    if (MUTATING_METHODS.has(method)) {
      const csrf = options._csrfOverride ?? readCsrfCookie() ?? this.fallbackCsrfToken;
      if (csrf) {
        headers[CSRF_HEADER_NAME] = csrf;
      }
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;

    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timeoutId =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : null;

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        credentials: 'include',
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new ApiClientError(408, 'request_timeout', 'Request timed out. Please try again.');
      }
      if (externalSignal?.aborted) {
        throw err;
      }
      throw new ApiClientError(
        0,
        'network_error',
        'Unable to reach Pikapi API. Check your network or server connection.',
      );
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    const contentType = res.headers.get('content-type') ?? '';
    const isJsonContentType = contentType.toLowerCase().includes('application/json');

    let rawText = '';
    try {
      rawText = await res.text();
    } catch {
      rawText = '';
    }

    let payload: Record<string, unknown> | null = null;
    const trimmed = rawText.trim();
    const looksLikeJson =
      isJsonContentType || trimmed.startsWith('{') || trimmed.startsWith('[');
    if (trimmed.length > 0 && looksLikeJson) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        if (res.ok) {
          throw new ApiClientError(
            res.status,
            'invalid_json',
            'Received a malformed JSON response from the API.',
          );
        }
        payload = null;
      }
    }

    const errorCode =
      payload && typeof payload['error'] === 'string'
        ? payload['error']
        : `http_${res.status}`;

    // Auto-refresh CSRF token and retry once if a mutating request hit a stale CSRF token
    if (
      res.status === 403 &&
      errorCode === 'invalid_csrf_token' &&
      MUTATING_METHODS.has(method) &&
      !options._csrfRetried &&
      !CSRF_RETRY_EXEMPT_PATHS.has(path)
    ) {
      const refreshedToken = await this.refreshCsrfToken(options.signal);
      if (refreshedToken) {
        return this.request<T>(path, {
          ...options,
          _csrfRetried: true,
          _csrfOverride: refreshedToken,
        });
      }
    }

    // Trigger session-expired redirect on 401, except for upstream Google OAuth NEEDS_AUTH
    if (res.status === 401 && !options.skipAuthRedirect && errorCode !== 'NEEDS_AUTH') {
      if (this.onUnauthorized) {
        this.onUnauthorized();
      } else if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        const currentTarget = sanitizeReturnPath(
          `${window.location.pathname}${window.location.search}`,
        );
        const loginHref =
          currentTarget !== '/' ? `/login?next=${encodeURIComponent(currentTarget)}` : '/login';
        window.location.assign(loginHref);
      }
    }

    if (!res.ok) {
      const message =
        payload && typeof payload['message'] === 'string' && payload['message'].trim().length > 0
          ? payload['message']
          : buildNonJsonErrorMessage(res.status);
      throw new ApiClientError(res.status, errorCode, message);
    }

    return (payload ?? {}) as T;
  }

  // --- Auth ---
  public async getSession(): Promise<AuthSessionResponse> {
    const res = await this.request<AuthSessionResponse>('/api/auth/session', {
      skipAuthRedirect: true,
    });
    if (res.csrfToken) {
      this.fallbackCsrfToken = res.csrfToken;
    }
    return res;
  }

  public async login(input: { email?: string; password: string }): Promise<LoginResponse> {
    const body = input.email?.trim()
      ? { email: input.email.trim(), password: input.password }
      : { password: input.password };
    const res = await this.request<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body,
      skipAuthRedirect: true,
    });
    if (res.csrfToken) {
      this.fallbackCsrfToken = res.csrfToken;
    }
    return res;
  }

  public async logout(): Promise<{ ok: boolean }> {
    const res = await this.request<{ ok: boolean }>('/api/auth/logout', {
      method: 'POST',
      skipAuthRedirect: true,
    });
    this.fallbackCsrfToken = null;
    return res;
  }

  // --- Health & Delegate ---
  public getDelegateHealth(): Promise<DelegateHealthResponse> {
    return this.request<DelegateHealthResponse>('/api/delegate/health');
  }

  public getReauthStatus(): Promise<ReAuthPortalStatus> {
    return this.request<ReAuthPortalStatus>('/api/delegate/reauth');
  }

  public controlReauthPortal(input: {
    action: 'start' | 'stop';
    ttlMs?: number;
  }): Promise<ReAuthPortalStatus> {
    return this.request<ReAuthPortalStatus>('/api/delegate/reauth', {
      method: 'POST',
      body: input,
      timeoutMs: REAUTH_CONTROL_TIMEOUT_MS,
    });
  }

  public triggerDryRun(input: {
    meetUrl: string;
    meetingId?: string;
    leaveAfterMs?: number;
    sendTestChat?: boolean;
  }): Promise<DryRunResult> {
    return this.request<DryRunResult>('/api/delegate/dry-run', {
      method: 'POST',
      body: input,
    });
  }

  public getDryRunStatus(jobId: string): Promise<DryRunJobStatus> {
    return this.request<DryRunJobStatus>(`/api/delegate/dry-run/${encodeURIComponent(jobId)}`);
  }

  // --- Google OAuth & Sync ---
  public getGoogleOAuthStatus(): Promise<GoogleOAuthStatus> {
    return this.request<GoogleOAuthStatus>('/api/oauth/google/status');
  }

  public connectGoogleOAuth(): Promise<GoogleConnectResponse> {
    return this.request<GoogleConnectResponse>('/api/oauth/google/connect', {
      method: 'POST',
    });
  }

  public disconnectGoogleOAuth(): Promise<{ disconnected: boolean }> {
    return this.request<{ disconnected: boolean }>('/api/oauth/google/disconnect', {
      method: 'POST',
    });
  }

  public syncCalendar(): Promise<CalendarSyncResponse> {
    return this.request<CalendarSyncResponse>('/api/calendar/sync', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    });
  }

  public getWorkspaceAllowlists(): Promise<WorkspaceAllowlistsResponse> {
    return this.request<WorkspaceAllowlistsResponse>('/api/workspace/allowlists');
  }

  public updateWorkspaceAllowlists(
    input: Partial<WorkspaceAllowlistsResponse>,
  ): Promise<WorkspaceAllowlistsResponse> {
    return this.request<WorkspaceAllowlistsResponse>('/api/workspace/allowlists', {
      method: 'PUT',
      body: input,
    });
  }

  public syncWorkspaceContext(): Promise<WorkspaceContextSyncResponse> {
    return this.request<WorkspaceContextSyncResponse>('/api/workspace/sync-context', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    });
  }

  // --- Meetings & Settings ---
  public listMeetings(
    params: { filter?: 'upcoming' | 'recent' | 'all'; limit?: number } = {},
  ): Promise<MeetingListResponse> {
    const query = new URLSearchParams();
    if (params.filter) query.set('filter', params.filter);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const qs = query.toString();
    return this.request<MeetingListResponse>(`/api/meetings${qs ? `?${qs}` : ''}`);
  }

  public getMeeting(id: string): Promise<MeetingResponse> {
    return this.request<MeetingResponse>(`/api/meetings/${encodeURIComponent(id)}`);
  }

  public updateMeetingSettings(
    id: string,
    input: PatchMeetingSettingsInput,
  ): Promise<MeetingResponse> {
    return this.request<MeetingResponse>(`/api/meetings/${encodeURIComponent(id)}/settings`, {
      method: 'PATCH',
      body: input,
    });
  }

  public joinMeetNow(input: JoinMeetNowInput): Promise<JoinMeetNowResponse> {
    return this.request<JoinMeetNowResponse>('/api/meetings/join-now', {
      method: 'POST',
      body: input,
    });
  }

  public joinMeeting(id: string): Promise<JoinMeetingResponse> {
    return this.request<JoinMeetingResponse>(`/api/meetings/${encodeURIComponent(id)}/join`, {
      method: 'POST',
    });
  }

  public retryMeeting(id: string): Promise<RetryMeetingResponse> {
    return this.request<RetryMeetingResponse>(`/api/meetings/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    });
  }

  // --- Live Cockpit ---
  public createMeetingEventSource(meetingId: string): EventSource {
    return new EventSource(
      `${this.baseUrl}/api/meetings/${encodeURIComponent(meetingId)}/stream`,
      { withCredentials: true },
    );
  }

  public sendBotCommand(
    meetingId: string,
    command: BotCommandPayload,
  ): Promise<{ ok: boolean; command: BotCommand }> {
    return this.request<{ ok: boolean; command: BotCommand }>(
      `/api/meetings/${encodeURIComponent(meetingId)}/commands`,
      {
        method: 'POST',
        body: command,
      },
    );
  }

  // --- Post-Call Intelligence ---
  public getMeetingDetails(id: string): Promise<MeetingDetailsResponse> {
    return this.request<MeetingDetailsResponse>(
      `/api/meetings/${encodeURIComponent(id)}/details`,
    );
  }

  public synthesizeMeeting(
    id: string,
    options: { force?: boolean } = {},
  ): Promise<SynthesizeMeetingResponse> {
    return this.request<SynthesizeMeetingResponse>(
      `/api/meetings/${encodeURIComponent(id)}/synthesize`,
      {
        method: 'POST',
        body: options,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      },
    );
  }

  public askAboutMeeting(
    id: string,
    input: { question: string; limit?: number },
  ): Promise<MeetingQAResponse> {
    return this.request<MeetingQAResponse>(
      `/api/meetings/${encodeURIComponent(id)}/ask`,
      {
        method: 'POST',
        body: input,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      },
    );
  }

  public askAcrossMeetings(input: {
    question: string;
    meetingIds?: string[];
    limit?: number;
  }): Promise<MeetingQAResponse> {
    return this.request<MeetingQAResponse>('/api/meetings/ask', {
      method: 'POST',
      body: input,
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    });
  }

  public correctAgentTurn(
    turnId: string,
    correction: string,
  ): Promise<CorrectTurnResponse> {
    return this.request<CorrectTurnResponse>(
      `/api/turns/${encodeURIComponent(turnId)}/correct`,
      {
        method: 'POST',
        body: { correction },
      },
    );
  }

  public updateActionItemStatus(
    id: string,
    status: ActionItemStatus,
  ): Promise<{ actionItem: ActionItem }> {
    return this.request<{ actionItem: ActionItem }>(
      `/api/action-items/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: { status },
      },
    );
  }

  // --- Persona & Context Vault ---
  public async getPersona(): Promise<{ persona: PersonaProfile }> {
    return this.request<{ persona: PersonaProfile }>('/api/persona');
  }

  public updatePersona(input: PersonaUpdateInput): Promise<{ persona: PersonaProfile }> {
    return this.request<{ persona: PersonaProfile }>('/api/persona', {
      method: 'PUT',
      body: input,
    });
  }

  public updateDailyNote(input: {
    note: string;
    sensitivity?: SensitivityLevel;
  }): Promise<DailyNoteResponse> {
    return this.request<DailyNoteResponse>('/api/persona/daily-note', {
      method: 'PUT',
      body: input,
    });
  }

  public getNeverDisclose(): Promise<{ rules: string[] }> {
    return this.request<{ rules: string[] }>('/api/persona/never-disclose');
  }

  public updateNeverDisclose(
    rules: string[],
  ): Promise<{ rules: string[]; persona: PersonaProfile }> {
    return this.request<{ rules: string[]; persona: PersonaProfile }>(
      '/api/persona/never-disclose',
      {
        method: 'PUT',
        body: { rules },
      },
    );
  }

  public listContextDocuments(
    params: {
      sourceType?: ContextSourceType;
      sensitivity?: SensitivityLevel;
      limit?: number;
    } = {},
  ): Promise<{ documents: ContextDocumentItem[] }> {
    const query = new URLSearchParams();
    if (params.sourceType) query.set('sourceType', params.sourceType);
    if (params.sensitivity) query.set('sensitivity', params.sensitivity);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const qs = query.toString();
    return this.request<{ documents: ContextDocumentItem[] }>(
      `/api/context/documents${qs ? `?${qs}` : ''}`,
    );
  }

  public createContextDocument(input: {
    title: string;
    content: string;
    sensitivity?: SensitivityLevel;
    sourceType?: ContextSourceType;
    sourceId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{
    document: ContextDocumentItem;
    chunksCount: number;
    embeddedCount: number;
    reusedCount: number;
  }> {
    return this.request('/api/context/documents', {
      method: 'POST',
      body: input,
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    });
  }

  public deleteContextDocument(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.request<{ deleted: boolean; id: string }>(
      `/api/context/documents/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      },
    );
  }

  public searchContext(input: {
    query: string;
    limit?: number;
    allowedSensitivities?: SensitivityLevel[];
    liveCall?: boolean;
  }): Promise<ContextSearchResponse> {
    return this.request<ContextSearchResponse>('/api/context/search', {
      method: 'POST',
      body: input,
    });
  }
}

export const apiClient = new PikapiApiClient();
