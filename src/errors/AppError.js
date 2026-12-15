export class AppError extends Error {
  constructor(message, { status = 500, code = 'INTERNAL_ERROR', cause, isOperational = true, details } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.isOperational = isOperational;
    if (details !== undefined) this.details = details;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class ValidationError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 400, code: 'VALIDATION_ERROR', ...options });
  }
}

export class NotFoundError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 404, code: 'RESOURCE_NOT_FOUND', ...options });
  }
}

export class ConflictError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 409, code: 'RESOURCE_CONFLICT', ...options });
  }
}

export class ForbiddenError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 403, code: 'FORBIDDEN', ...options });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 503, code: 'SERVICE_UNAVAILABLE', ...options });
  }
}

export class ExternalServiceError extends AppError {
  constructor(message, options = {}) {
    super(message, { status: 502, code: 'EXTERNAL_SERVICE_ERROR', ...options });
  }
}
