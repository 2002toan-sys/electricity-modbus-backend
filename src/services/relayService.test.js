import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { RelayService } = await import('./relayService.js');
after(cleanup);

const createRelayService = (overrides = {}) => {
  const calls = {
    writes: [],
    desiredUpdates: [],
    logs: []
  };
  const dependencies = {
    commandQueue: {
      enqueueTransaction: (...args) => {
        calls.writes.push(args);
        args[2]?.(null, {
          commandId: `command-${calls.writes.length}`,
          status: 'VERIFIED',
          operations: args[1]
        });
      }
    },
    stateManager: {
      getRoomState: () => ({ y_output_main: true }),
      getAllRoomStates: () => ({
        '201': { y_output_main: true },
        '202': { y_output_main: false }
      }),
      getCoilState: () => ({ y_output_main: false, y_output_sub: true }),
      getDesiredRelayState: () => ({ y_output_main: false, y_output_sub: true }),
      updateDesiredRelayStates: (operations) => {
        calls.desiredUpdates.push(operations);
        return true;
      }
    },
    config: {
      app: { write_relay_enabled: true, interlock_enabled: true },
      plcs: [{ floor: 2 }],
      getPLCConfig: () => ({ dataRegisters: { startAddress: 100, count: 2 } }),
      getRoomsByFloor: () => [{ room: '201' }],
      getRoomMapping: () => ({
        floor: 2,
        y_main_coil: 10,
        y_sub_coil: 11,
        y_output_main: 0,
        y_output_sub: 1
      })
    },
    logger: {
      error: (message) => calls.logs.push(['error', message]),
      info: (message) => calls.logs.push(['info', message]),
      warn: (message) => calls.logs.push(['warn', message]),
      debug: (message) => calls.logs.push(['debug', message])
    },
    ...overrides
  };

  return { service: new RelayService(dependencies), calls, dependencies };
};

test('setRelay verifies the requested relay and preserves the established response shape', async () => {
  const { service, calls } = createRelayService();

  const result = await service.setRelay('201', 'main', 'on', 'admin');

  assert.equal(calls.writes[0][0], 2);
  assert.deepEqual(calls.writes[0][1][0], {
    type: 'WRITE_COIL',
    room: '201',
    relayType: 'main',
    address: 10,
    value: true,
    verify: {
      startAddress: 100,
      count: 2,
      registerIndex: 1,
      bitIndex: 0,
      expected: true
    }
  });
  assert.deepEqual(calls.writes[0][3], { source: 'api' });
  assert.deepEqual(calls.desiredUpdates, [[{
    room: '201',
    relayType: 'main',
    value: true
  }]]);
  assert.deepEqual(
    { room: result.room, status: result.status, type: result.type, floor: result.floor },
    { room: '201', status: 'on', type: 'main', floor: 2 }
  );
  assert.equal(result.verificationStatus, 'VERIFIED');
  assert.equal(result.commandId, 'command-1');
  assert.equal(Number.isNaN(Date.parse(result.timestamp)), false);
});

test('setRelay preserves user relay permission checks', async () => {
  const { service } = createRelayService();

  await assert.rejects(
    service.setRelay('201', 'main', 'on'),
    /Authenticated role cannot control relays/
  );
  await assert.rejects(
    service.setRelay('201', 'main', 'off', 'user'),
    /User role cannot control main relay/
  );

  const { service: allowedSubService } = createRelayService();
  await allowedSubService.setRelay('201', 'sub', 'on', 'user');

  const { service: subService, dependencies } = createRelayService();
  dependencies.stateManager.getRoomState = () => ({ y_output_main: false });
  await assert.rejects(
    subService.setRelay('201', 'sub', 'on', 'user'),
    /User can only control sub relay when main relay is ON/
  );
});

test('setRelay rejects when relay writes are disabled or room mapping is missing', async () => {
  const { service, dependencies } = createRelayService();
  dependencies.config.app.write_relay_enabled = false;
  await assert.rejects(service.setRelay('201', 'main', 'on', 'admin'), /functionality is disabled/);

  dependencies.config.app.write_relay_enabled = true;
  dependencies.config.getRoomMapping = () => undefined;
  await assert.rejects(service.setRelay('201', 'main', 'on', 'admin'), /Room 201 not in mapping/);
});

test('setRelay rejects failed writes and does not update local state', async () => {
  const { service, dependencies, calls } = createRelayService();
  dependencies.commandQueue.enqueueTransaction = (...args) => {
    calls.writes.push(args);
    args[2](new Error('PLC write failed'));
  };

  await assert.rejects(service.setRelay('201', 'main', 'off', 'admin'), /PLC write failed/);
  assert.deepEqual(calls.desiredUpdates, []);
  assert.equal(calls.logs[0][0], 'error');
});

test('turning off main queues sub off when the interlock is enabled', async () => {
  const { service, calls } = createRelayService();

  await service.setRelay('201', 'main', 'off', 'admin');

  assert.deepEqual(calls.writes[0][1].map(({ address, value }) => ({ address, value })), [
    { address: 10, value: false },
    { address: 11, value: false }
  ]);
  assert.equal(calls.writes.length, 1);
});

test('turning off main does not queue sub when the interlock is disabled', async () => {
  const { service, calls, dependencies } = createRelayService();
  dependencies.config.app.interlock_enabled = false;

  await service.setRelay('201', 'main', 'off', 'admin');

  assert.equal(calls.writes[0][1].length, 1);
});

test('restores saved relay states sequentially without interlock changing the saved values', async () => {
  const { service, calls } = createRelayService();

  const result = await service.restoreSavedRelayStates();

  assert.deepEqual(calls.writes.map(([floor, operations]) => [
    floor,
    operations[0].address,
    operations[0].value
  ]), [
    [2, 10, false],
    [2, 11, true]
  ]);
  assert.deepEqual(result, {
    restored: [
      { room: '201', type: 'main', status: 'off' },
      { room: '201', type: 'sub', status: 'on' }
    ],
    skipped: [],
    errors: []
  });
});

test('skips saved relay states when their PLC floor is disconnected', async () => {
  const { service, calls, dependencies } = createRelayService();
  dependencies.commandQueue.isFloorConnected = () => false;

  const result = await service.restoreSavedRelayStates();

  assert.deepEqual(calls.writes, []);
  assert.deepEqual(result.skipped, [
    { room: '201', reason: 'PLC floor 2 is disconnected' }
  ]);
});

test('relay restore uses saved desired state instead of the observed PLC state', async () => {
  const { service, calls, dependencies } = createRelayService();
  dependencies.stateManager.getCoilState = () => ({
    y_output_main: true,
    y_output_sub: false
  });
  dependencies.stateManager.getDesiredRelayState = () => ({
    y_output_main: false,
    y_output_sub: true
  });

  await service.restoreSavedRelayStates();

  assert.deepEqual(calls.writes.map(([, operations]) => operations[0].value), [false, true]);
});


test('getMainRelayStatuses returns observed main relay status for requested rooms or all rooms', () => {
  const { service } = createRelayService();

  assert.deepEqual(service.getMainRelayStatuses(), {
    '201': 'on',
    '202': 'off'
  });
  assert.deepEqual(service.getMainRelayStatuses(['202', '999']), {
    '202': 'off',
    '999': 'off'
  });
});
