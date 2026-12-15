export class AppError extends Error {
  constructor(message, { status = 500, code = 'INTERNAL_ERROR', cause, isOperational = true } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.isOperational = isOperational;
    Error.captureStackTrace?.(this, this.constructor);
  }
}
