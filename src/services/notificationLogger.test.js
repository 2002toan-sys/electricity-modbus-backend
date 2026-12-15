import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { NotificationLogger } = await import('./notificationLogger.js');
const { NotificationRepository } = await import('../repositories/notificationRepository.js');
after(cleanup);

function createLogger() {
  const calls = { prepared: [], runs: [], rows: [], logs: [] };
  const db = {
    prepare(sql) {
      calls.prepared.push(sql);
      if (sql.includes('SELECT id, room_number')) {
        return { all: (limit) => {
          calls.rows.push(limit);
          return [{ id: 'n1', room_number: '201', message: 'Guest arrived', state_name: 'Có khách', timestamp: '2026-01-01T00:00:00.000Z', is_read: 1 }];
        } };
      }
      return { run: (...args) => calls.runs.push({ sql, args }) };
    }
  };
  const logger = {
    debug: (message) => calls.logs.push(['debug', message]),
    info: (message) => calls.logs.push(['info', message]),
    error: (message) => calls.logs.push(['error', message])
  };
  return { service: new NotificationLogger({ repository: new NotificationRepository(db), logger }), calls };
}

test('saveNotification preserves persisted columns and public result mapping', () => {
  const { service, calls } = createLogger();
  const result = service.saveNotification({
    id: 123,
    room: 201,
    message: 'Guest arrived',
    stateName: 'Có khách',
    timestamp: '2026-01-01T00:00:00.000Z',
    read: true
  });

  assert.deepEqual(result, {
    id: '123',
    room: '201',
    message: 'Guest arrived',
    stateName: 'Có khách',
    timestamp: '2026-01-01T00:00:00.000Z',
    read: true
  });
  assert.deepEqual(calls.runs[0].args, [{
    id: '123',
    room_number: '201',
    message: 'Guest arrived',
    state_name: 'Có khách',
    timestamp: '2026-01-01T00:00:00.000Z',
    is_read: 1
  }]);
});

test('loadNotifications maps database rows and passes through the requested limit', () => {
  const { service, calls } = createLogger();
  assert.deepEqual(service.loadNotifications(25), [{
    id: 'n1',
    room: '201',
    message: 'Guest arrived',
    stateName: 'Có khách',
    timestamp: '2026-01-01T00:00:00.000Z',
    read: true
  }]);
  assert.deepEqual(calls.rows, [25]);
});

test('read status and clear operations delegate to repository statements', () => {
  const { service, calls } = createLogger();
  assert.equal(service.updateNotificationReadStatus(123, true), true);
  assert.equal(service.clearAllNotifications(), true);
  assert.match(calls.runs[0].sql, /UPDATE notifications SET is_read/);
  assert.deepEqual(calls.runs[0].args, [1, '123']);
  assert.match(calls.runs[1].sql, /DELETE FROM notifications/);
});

test('database failures retain the established fallback values', () => {
  const errors = [];
  const db = {
    prepare() {
      return {
        run() { throw new Error('write failed'); },
        all() { throw new Error('read failed'); }
      };
    }
  };
  const service = new NotificationLogger({
    repository: new NotificationRepository(db),
    logger: { debug() {}, info() {}, error: (message) => errors.push(message) }
  });

  assert.equal(service.saveNotification({ room: '201' }), null);
  assert.deepEqual(service.loadNotifications(), []);
  assert.equal(service.updateNotificationReadStatus('n1', true), false);
  assert.equal(service.clearAllNotifications(), false);
  assert.equal(errors.length, 4);
});
