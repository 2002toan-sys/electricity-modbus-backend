import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AppError,
  ConflictError,
  ExternalServiceError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError
} from './AppError.js';

test('AppError exposes stable metadata and preserves an underlying cause', () => {
  const cause = new Error('database unavailable');
  const error = new AppError('Operation failed', {
    status: 500, code: 'OPERATION_FAILED', cause, details: { operation: 'save' }
  });
  assert.equal(error.name, 'AppError');
  assert.equal(error.status, 500);
  assert.equal(error.code, 'OPERATION_FAILED');
  assert.equal(error.cause, cause);
  assert.deepEqual(error.details, { operation: 'save' });
  assert.equal(error.isOperational, true);
});

test('typed application errors provide stable HTTP and machine-readable codes', () => {
  const cases = [
    [new ValidationError('Invalid input'), 400, 'VALIDATION_ERROR'],
    [new NotFoundError('Missing resource'), 404, 'RESOURCE_NOT_FOUND'],
    [new ConflictError('Conflict'), 409, 'RESOURCE_CONFLICT'],
    [new ForbiddenError('Forbidden'), 403, 'FORBIDDEN'],
    [new ServiceUnavailableError('Unavailable'), 503, 'SERVICE_UNAVAILABLE'],
    [new ExternalServiceError('PLC failed'), 502, 'EXTERNAL_SERVICE_ERROR']
  ];
  for (const [error, status, code] of cases) {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.isOperational, true);
  }
});
