export class PikapiError extends Error {
  public readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class InvalidStateTransitionError extends PikapiError {
  public readonly fromState: string;
  public readonly toState: string;
  public readonly allowedTransitions: readonly string[];

  constructor(fromState: string, toState: string, allowedTransitions: readonly string[]) {
    super(
      'INVALID_STATE_TRANSITION',
      `Invalid meeting state transition from "${fromState}" to "${toState}". Allowed: [${allowedTransitions.join(', ')}]`,
    );
    this.fromState = fromState;
    this.toState = toState;
    this.allowedTransitions = allowedTransitions;
  }
}

export class OptimisticLockError extends PikapiError {
  public readonly entity: string;
  public readonly id: string;
  public readonly expectedVersion: number;

  constructor(entity: string, id: string, expectedVersion: number) {
    super(
      'OPTIMISTIC_LOCK_CONFLICT',
      `Optimistic lock conflict on ${entity}(${id}) at expected version ${expectedVersion}`,
    );
    this.entity = entity;
    this.id = id;
    this.expectedVersion = expectedVersion;
  }
}

export class EntityNotFoundError extends PikapiError {
  public readonly entity: string;
  public readonly id: string;

  constructor(entity: string, id: string) {
    super('ENTITY_NOT_FOUND', `${entity}(${id}) was not found`);
    this.entity = entity;
    this.id = id;
  }
}

export class EncryptionConfigError extends PikapiError {
  constructor(message: string) {
    super('ENCRYPTION_CONFIG_ERROR', message);
  }
}

export class EncryptionDecryptionError extends PikapiError {
  constructor(message: string, options?: ErrorOptions) {
    super('ENCRYPTION_DECRYPTION_ERROR', message, options);
  }
}

export class ConfigValidationError extends PikapiError {
  public readonly issues: ReadonlyArray<{ path: string; message: string }>;

  constructor(issues: ReadonlyArray<{ path: string; message: string }>) {
    const summary = issues.map((i) => `${i.path || '<root>'}: ${i.message}`).join('; ');
    super('CONFIG_VALIDATION_ERROR', `Invalid configuration: ${summary}`);
    this.issues = issues;
  }
}
