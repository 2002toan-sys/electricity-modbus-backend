import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { StateManager } = await import('./stateManager.js');
const { RoomStateRepository } = await import('../repositories/roomStateRepository.js');
after(cleanup);

const createStateManager = (initialRows = [], initialDesiredRows = [], options = {}) => {
  const calls = {
    snapshotUpdates: [],
    desiredUpdates: [],
    histories: [],
    notifications: [],
    logs: []
  };
  const db = {
    prepare(sql) {
      if (sql.includes('main_relay_status = @mainRelayStatus')) {
        return { run: (values) => calls.snapshotUpdates.push(values) };
      }
      if (sql.includes('INSERT INTO room_desired_states')) {
        return { run: (values) => calls.desiredUpdates.push(values) };
      }
      if (sql.includes('SELECT * FROM room_desired_states WHERE')) {
        return { get: (room) => initialDesiredRows.find((row) => row.room_number === room) };
      }
      if (sql.includes('SELECT * FROM room_desired_states')) {
        return { all: () => initialDesiredRows };
      }
      if (sql.includes('SELECT * FROM room_current_states WHERE')) {
        return { get: (room) => initialRows.find((row) => row.room_number === room) };
      }
      return { all: () => initialRows };
    },
    transaction: (callback) => callback
  };
  const logger = {
    info: (message) => calls.logs.push(['info', message]),
    error: (message) => calls.logs.push(['error', message])
  };
  const notificationService = {
    generateMessage: (room, previous, next) => `${room}:${previous}->${next}`,
    sendNotification: (...args) => calls.notifications.push(args)
  };
  const historyLogger = {
    logStateChange: (...args) => calls.histories.push(args)
  };

  return {
    stateManager: new StateManager({
      logger,
      historyLogger,
      notificationService,
      repository: new RoomStateRepository(db),
      ...options
    }),
    calls
  };
};

test('StateManager maps PLC bits to known room states and persists changes', () => {
  const initialRows = [{
    room_number: '201',
    state: 0,
    state_name: 'Trống',
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 0,
    main_relay_status: 0,
    sub_relay_status: 0,
    last_updated: '2026-01-01T00:00:00.000Z'
  }];
  const { stateManager, calls } = createStateManager(initialRows);

  stateManager.updateRoomState('201', 0, 1, {
    floor: 2,
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 1
  });

  assert.equal(stateManager.getRoomState('201').state, 1);
  assert.equal(stateManager.getRoomState('201').stateName, 'Chờ khách');
  assert.equal(stateManager.getRoomState('201').y_output_main, true);
  assert.equal(calls.snapshotUpdates.length, 1);
  assert.deepEqual(calls.histories[0], ['201', 2, 'Trống', 'Chờ khách', '201:Trống->Chờ khách']);
  assert.deepEqual(calls.notifications[0], ['201', 'Trống', 'Chờ khách', '201:Trống->Chờ khách']);
});

test('StateManager only persists and notifies when calculated room state changes', () => {
  const initialRows = [{
    room_number: '201',
    state: 1,
    state_name: 'Chờ khách',
    x_input: 0,
    y_output_main: 1,
    y_output_sub: 0,
    main_relay_status: 1,
    sub_relay_status: 0
  }];
  const { stateManager, calls } = createStateManager(initialRows);

  stateManager.updateRoomState('201', 0, 1, {
    floor: 2,
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 1
  });

  assert.equal(calls.snapshotUpdates.length, 0);
  assert.equal(calls.histories.length, 0);
  assert.equal(calls.notifications.length, 0);
});

test('StateManager projects relay changes through the observed snapshot persistence path', () => {
  const { stateManager, calls } = createStateManager();

  assert.equal(stateManager.updateCoilState('201', 'main', true), true);
  assert.equal(stateManager.updateCoilState('201', 'main', true), false);
  assert.equal(stateManager.updateCoilState('201', 'sub', false), false);

  assert.equal(calls.snapshotUpdates.length, 1);
  assert.deepEqual(stateManager.getCoilState('201'), {
    y_output_main: true,
    y_output_sub: false,
    timestamp: stateManager.getCoilState('201').timestamp
  });
});

test('StateManager keeps desired relay state separate from observed PLC state', () => {
  const { stateManager, calls } = createStateManager();

  stateManager.applyObservedRoomState({
    room: '201',
    floor: 2,
    xInput: false,
    yOutputMain: false,
    yOutputSub: false
  });
  stateManager.updateDesiredRelayStates([
    { room: '201', relayType: 'main', value: true }
  ]);

  assert.equal(stateManager.getCoilState('201').y_output_main, false);
  assert.equal(stateManager.getDesiredRelayState('201').y_output_main, true);
  assert.equal(calls.snapshotUpdates.length, 1);
  assert.equal(calls.desiredUpdates.length, 1);
});

test('StateManager loads a single room and rejects unknown rooms', () => {
  const rows = [{
    room_number: '201',
    state: 2,
    state_name: 'Có khách',
    x_input: 1,
    y_output_main: 1,
    y_output_sub: 0,
    main_relay_status: 1,
    sub_relay_status: 0
  }];
  const { stateManager } = createStateManager(rows);

  stateManager.loadRoomState(201);
  assert.equal(stateManager.getRoomState('201').stateName, 'Có khách');
  assert.throws(() => stateManager.loadRoomState(999), /Room state not found for room 999/);
});

test('StateManager applies a PLC snapshot consistently and persists only changes', () => {
  const initialRows = [{
    room_number: '201',
    state: 0,
    state_name: 'Trống',
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 0,
    main_relay_status: 0,
    sub_relay_status: 0,
    last_updated: '2026-01-01T00:00:00.000Z'
  }];
  const { stateManager, calls } = createStateManager(initialRows);
  const snapshot = {
    floor: 2,
    registers: [1, 1],
    rooms: [{
      room: '201',
      mapping: {
        floor: 2,
        x_input: 0,
        y_output_main: 0,
        y_output_sub: 1
      }
    }],
    observedAt: '2026-12-01T00:00:00.000Z',
    generation: 3
  };

  const firstResult = stateManager.applyPlcSnapshot(snapshot);
  assert.equal(firstResult.changedRooms.length, 1);
  assert.equal(stateManager.getRoomState('201').stateName, 'Có khách');
  assert.equal(stateManager.getCoilState('201').y_output_main, true);
  assert.equal(stateManager.getCoilState('201').timestamp, snapshot.observedAt);
  assert.equal(calls.snapshotUpdates.length, 1);
  assert.equal(calls.histories.length, 1);
  assert.equal(calls.notifications.length, 1);

  const secondResult = stateManager.applyPlcSnapshot({
    ...snapshot,
    observedAt: '2026-12-01T00:00:01.000Z'
  });
  assert.equal(secondResult.changedRooms.length, 0);
  assert.equal(calls.snapshotUpdates.length, 1);
  assert.equal(calls.histories.length, 1);
  assert.equal(calls.notifications.length, 1);
  assert.equal(stateManager.getRoomState('201').timestamp, '2026-12-01T00:00:01.000Z');
});

test('StateManager ignores snapshots from an older PLC generation', () => {
  const { stateManager, calls } = createStateManager([{
    room_number: '201',
    state: 0,
    state_name: 'Trống',
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 0,
    main_relay_status: 0,
    sub_relay_status: 0
  }]);
  const rooms = [{
    room: '201',
    mapping: { x_input: 0, y_output_main: 0, y_output_sub: 1 }
  }];

  stateManager.applyPlcSnapshot({
    floor: 2,
    registers: [0, 1],
    rooms,
    generation: 4
  });
  const staleResult = stateManager.applyPlcSnapshot({
    floor: 2,
    registers: [0, 0],
    rooms,
    generation: 3
  });

  assert.equal(staleResult.stale, true);
  assert.equal(stateManager.getRoomState('201').stateName, 'Chờ khách');
  assert.equal(calls.snapshotUpdates.length, 1);
});

test('StateManager retries dirty snapshots when SQLite recovers without a PLC change', () => {
  const retryTimers = [];
  const { stateManager, calls } = createStateManager([{
    room_number: '201',
    state: 0,
    state_name: 'Trống',
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 0,
    main_relay_status: 0,
    sub_relay_status: 0
  }], [], {
    persistenceRetryMs: 1,
    setTimeoutFn: (callback, delay) => {
      const timer = { callback, delay, unref() {} };
      retryTimers.push(timer);
      return timer;
    },
    clearTimeoutFn: () => {}
  });
  let unavailable = true;
  stateManager.repository.db.transaction = (callback) => () => {
    if (unavailable) {
      unavailable = false;
      throw new Error('database unavailable');
    }
    return callback();
  };

  const snapshot = {
    floor: 2,
    registers: [1, 1],
    rooms: [{
      room: '201',
      mapping: { floor: 2, x_input: 0, y_output_main: 0, y_output_sub: 1 }
    }],
    generation: 1
  };
  stateManager.applyPlcSnapshot(snapshot);

  assert.equal(stateManager.getRoomState('201').stateName, 'Có khách');
  assert.equal(stateManager.dirtyRooms.size, 1);
  assert.ok(calls.logs.some(([level, message]) => (
    level === 'error' && message.includes('database unavailable')
  )));

  assert.equal(retryTimers.length, 1);
  assert.equal(retryTimers[0].delay, 1);
  retryTimers[0].callback();
  assert.equal(stateManager.dirtyRooms.size, 0);
  assert.equal(calls.snapshotUpdates.length, 1);
  stateManager.destroy();
});
