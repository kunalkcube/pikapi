import { PikapiError } from '@pikapi/core';

export class AIGatewayError extends PikapiError {
  public readonly statusCode: number | undefined;
  public readonly responseBody: string | undefined;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      responseBody?: string;
      retryable?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super('AI_GATEWAY_ERROR', message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.statusCode = options.statusCode;
    this.responseBody = options.responseBody;
    this.retryable = options.retryable ?? false;
  }
}

export class AIGatewayTimeoutError extends PikapiError {
  public readonly timeoutMs: number;
  public readonly endpoint: string;

  constructor(endpoint: string, timeoutMs: number, cause?: unknown) {
    super(
      'AI_GATEWAY_TIMEOUT',
      `AI gateway request to ${endpoint} timed out after ${timeoutMs}ms`,
      cause !== undefined ? { cause } : undefined,
    );
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
  }
}

export class AIGatewayResponseError extends PikapiError {
  public readonly endpoint: string;

  constructor(endpoint: string, message: string, cause?: unknown) {
    super(
      'AI_GATEWAY_RESPONSE_ERROR',
      `Invalid response from AI gateway ${endpoint}: ${message}`,
      cause !== undefined ? { cause } : undefined,
    );
    this.endpoint = endpoint;
  }
}
