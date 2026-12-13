import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { MonitorService } = await import('./monitorService.js');
after(cleanup);

const createMonitorService = () => {
  const calls = { events: [], started: 0, stopped: 0, intervals: [], age: 0 };
  const commandQueue = {
    startAllPolling: () => { calls.started += 1; },
    stopAllPolling: () => { calls.stopped += 1; },
    getQueueStatus: () => ({
      floor_2: { tcpConnected: true, snapshotAgeMs: calls.age++ }
    })
  };
  const stateManager = {
    getAllRoomStates: () => ({
      201: { room: '201', stateName: 'Có khách', timestamp: '2026-12-01T00:00:00.000Z' },
      301: { room: '301', stateName: 'Trống', timestamp: '2026-12-01T00:00:00.000Z' }
    }),
    getAllCoilStates: () => ({
      201: { y_output_main: true },
      301: { y_output_main: false }
    }),
    lastSuccessfulReadAt: new Map([[2, '2026-12-01T00:00:00.000Z']])
  };
  const service = new MonitorService({
    commandQueue,
    stateManager,
    config: { getRoomsByFloor: () => [{ room: '201' }] },
    logger: { info: () => {} },
    setIntervalFn: (callback, delay) => {
      const interval = { callback, delay };
      calls.intervals.push(interval);
      return interval;
    },
    clearIntervalFn: (interval) => calls.events.push(['cleared', interval])
  });
  const io = {
    emit: (...args) => calls.events.push(args)
  };
  service.setSocketIO(io);
  return { service, calls, stateManager };
};

test('MonitorService broadcasts one floor snapshot with the established event shape', () => {
  const { service, calls } = createMonitorService();
  const observedAt = '2026-12-02T00:00:00.000Z';

  assert.equal(service.emitStateUpdate(2, observedAt), true);

  assert.equal(calls.events.length, 1);
  assert.equal(calls.events[0][0], 'roomStateUpdate');
  assert.deepEqual(Object.keys(calls.events[0][1]).sort(), [
    'coilStates',
    'queueStatus',
    'roomStates',
    'timestamp'
  ]);
  assert.deepEqual(Object.keys(calls.events[0][1].roomStates), ['201']);
  assert.deepEqual(Object.keys(calls.events[0][1].coilStates), ['201']);
  assert.equal(calls.events[0][1].timestamp, observedAt);
});

test('MonitorService sends the current snapshot to an authenticated new socket', () => {
  const { service, calls } = createMonitorService();
  const socketEvents = [];

  service.emitInitialState({ emit: (...args) => socketEvents.push(args) });

  assert.equal(socketEvents[0][0], 'roomStateUpdate');
  assert.deepEqual(Object.keys(socketEvents[0][1].roomStates), ['201', '301']);
});

test('MonitorService heartbeat emits connection status only, not repeated room snapshots', () => {
  const { service, calls } = createMonitorService();

  service.startMonitoring();
  calls.intervals[0].callback();
  calls.intervals[0].callback();

  assert.equal(calls.started, 1);
  assert.deepEqual(calls.events.map(([event]) => event), ['plcStatus']);
  service.destroy();
  assert.equal(calls.stopped, 1);
});
