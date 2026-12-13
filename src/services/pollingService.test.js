import assert from 'node:assert/strict';
import test from 'node:test';
import { PollingService } from './pollingService.js';

const createPollingService = () => {
  const calls = { reads: [], cleared: [], timers: [] };
  const commandQueue = {
    enqueueReadHoldingRegisters: (...args) => {
      calls.reads.push(args);
      return calls.reads.length === 1 ? { commandId: 'read-1' } : null;
    },
    clearQueuedReads: (floor) => calls.cleared.push(floor)
  };
  const config = {
    app: { polling_interval: 500 },
    plcs: [{ floor: 2, dataRegisters: { startAddress: 100, count: 2 } }],
    getPLCConfig: () => ({ dataRegisters: { startAddress: 200, count: 2 } })
  };
  const service = new PollingService({
    commandQueue,
    config,
    logger: { info: () => {} },
    setTimeoutFn: (callback, delay) => {
      const timer = { callback, delay };
      calls.timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => calls.cleared.push(timer)
  });
  return { service, calls };
};

test('PollingService skips ticks while the previous READ remains in flight', () => {
  const { service, calls } = createPollingService();

  service.startFloor(2, 100, 2);
  assert.deepEqual(calls.reads, [[2, 100, 2]]);
  calls.timers[0].callback();

  assert.equal(calls.reads.length, 2);
  assert.equal(service.skippedTicks.get('floor_2'), 1);
  service.stopFloor(2);
});

test('PollingService keeps one timer per floor and applies interval changes', () => {
  const { service, calls } = createPollingService();

  service.startAll();
  service.startFloor(2, 100, 2);
  assert.equal(calls.timers.length, 1);

  service.updateInterval(1000);
  assert.ok(calls.cleared.includes(2));
  assert.equal(calls.timers[1].delay, 1000);
  assert.deepEqual(calls.reads[1], [2, 200, 2]);
  service.destroy();
});
