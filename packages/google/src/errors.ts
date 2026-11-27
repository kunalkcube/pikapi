import { PikapiError } from '@pikapi/core';

export interface GoogleNeedsAuthErrorOptions extends ErrorOptions {
  userId?: string;
  reason?: string;
  oauthError?: string;
}

export class GoogleNeedsAuthError extends PikapiError {
  public readonly userId: string | undefined;
  public readonly reason: string | undefined;
  public readonly oauthError: string | undefined;

  constructor(message = 'Google Workspace re-authentication is required', options: GoogleNeedsAuthErrorOptions = {}) {
    super('NEEDS_AUTH', message, options);
    this.userId = options.userId;
    this.reason = options.reason;
    this.oauthError = options.oauthError;
  }
}

export interface GoogleOAuthErrorOptions extends ErrorOptions {
  status?: number;
  oauthError?: string;
}

export class GoogleOAuthError extends PikapiError {
  public readonly status: number | undefined;
  public readonly oauthError: string | undefined;

  constructor(message: string, options: GoogleOAuthErrorOptions = {}) {
    super('GOOGLE_OAUTH_ERROR', message, options);
    this.status = options.status;
    this.oauthError = options.oauthError;
  }
}

export interface GoogleApiErrorOptions extends ErrorOptions {
  status: number;
  endpoint: string;
  googleErrorCode?: string;
  responseBody?: unknown;
}

export class GoogleApiError extends PikapiError {
  public readonly status: number;
  public readonly endpoint: string;
  public readonly googleErrorCode: string | undefined;
  public readonly responseBody: unknown;

  constructor(message: string, options: GoogleApiErrorOptions) {
    super('GOOGLE_API_ERROR', message, options);
    this.status = options.status;
    this.endpoint = options.endpoint;
    this.googleErrorCode = options.googleErrorCode;
    this.responseBody = options.responseBody;
  }
}
