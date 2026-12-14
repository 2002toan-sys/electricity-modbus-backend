import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { CommandQueue } = await import('./commandQueue.js');
after(cleanup);

const createQueue = (overrides = {}) => {
  const calls = { writes: [], snapshots: [], logs: [], reconnects: [] };
  const clients = new Map([['floor_2', { connected: true }]]);
  const dependencies = {
    plcManager: {
      clients,
      getConnectionStatus: (floor) => ({
        connected: clients.get(`floor_${floor}`)?.connected ?? false,
        lifecycleState: clients.get(`floor_${floor}`)?.connected ? 'connected' : 'disconnected',
        generation: 1
      }),
      writeCoil: async (...args) => {
        calls.writes.push(['coil', ...args]);
        return true;
      },
      writeRegister: async (...args) => {
        calls.writes.push(['register', ...args]);
        return true;
      },
      readRegisters: async () => [0, 0],
      readCoils: async () => [false],
      requestReconnect: (...args) => {
        calls.reconnects.push(args);
        const entry = clients.get(`floor_${args[0]}`);
        if (entry) entry.connected = false;
        return true;
      }
    },
    stateManager: {
      updateRoomState: () => {},
      updateCoilState: () => {},
      applyPlcSnapshot: (snapshot) => calls.snapshots.push(snapshot)
    },
    config: {
      app: { polling_interval: 500 },
      plcs: [{ floor: 2, dataRegisters: { startAddress: 100, count: 2 } }],
      getRoomsByFloor: () => [],
      getPLCConfig: () => undefined
    },
    logger: {
      info: (...args) => calls.logs.push(['info', ...args]),
      warn: (...args) => calls.logs.push(['warn', ...args]),
      error: (...args) => calls.logs.push(['error', ...args]),
      debug: (...args) => calls.logs.push(['debug', ...args])
    },
    ...overrides
  };

  return { queue: new CommandQueue(dependencies), dependencies, calls };
};

const enqueueAndWait = (queue, method, ...args) => new Promise((resolve, reject) => {
  queue[method](...args, (error, result) => {
    if (error) reject(error);
    else resolve(result);
  });
});

const plcError = (message, code) => Object.assign(new Error(message), { code });

test('CommandQueue reports PLC lifecycle and snapshot freshness in floor status', () => {
  const { queue } = createQueue();
  const status = queue.getQueueStatus().floor_2;

  assert.equal(status.lifecycleState, 'connected');
  assert.equal(status.snapshotAgeMs, null);
  assert.equal(status.snapshotStale, true);
  queue.destroy();
});

test('CommandQueue executes queued writes and calls back with the result', async () => {
  const { queue, calls } = createQueue();
  const result = await enqueueAndWait(queue, 'enqueueWriteCoil', 2, 14, true);

  assert.equal(result, true);
  assert.deepEqual(calls.writes.map((args) => args.slice(0, 4)), [['coil', 2, 14, true]]);
  queue.destroy();
});

test('CommandQueue exposes pending and active commands in queue status', async () => {
  const { queue, dependencies, calls } = createQueue();
  let releaseWrite;
  let writeCount = 0;
  dependencies.plcManager.writeCoil = (...args) => {
    calls.writes.push(['coil', ...args]);
    writeCount += 1;
    if (writeCount > 1) return Promise.resolve(true);
    return new Promise((resolve) => {
      releaseWrite = resolve;
    });
  };
  const activeResult = enqueueAndWait(queue, 'enqueueWriteCoil', 2, 14, true);
  const activeCommandId = queue.activeCommands.get('floor_2').commandId;
  const pendingResult = enqueueAndWait(queue, 'enqueueWriteCoil', 2, 15, true);

  const status = queue.getQueueStatus().floor_2;
  assert.equal(status.pendingCommands, 1);
  assert.equal(status.queueCapacity, 100);
  assert.equal(status.activeCommand.commandId, activeCommandId);
  assert.equal(status.activeCommand.type, 'WRITE');

  releaseWrite(true);
  assert.equal(await activeResult, true);
  assert.equal(await pendingResult, true);
  assert.equal(queue.getQueueStatus().floor_2.activeCommand, null);
  queue.destroy();
});

test('CommandQueue retains scheduler ownership until a timed-out Modbus request settles', async () => {
  const { queue, dependencies, calls } = createQueue();
  queue.executionTimeoutMs = 10;
  let settleWrite;
  dependencies.plcManager.writeCoil = (...args) => {
    calls.writes.push(['coil', ...args]);
    return new Promise((resolve) => {
      settleWrite = resolve;
    });
  };
  dependencies.plcManager.requestReconnect = (...args) => {
    calls.reconnects.push(args);
    dependencies.plcManager.clients.get('floor_2').connected = false;
    setTimeout(() => settleWrite(true), 40);
    return true;
  };

  const activeResult = new Promise((resolve) => {
    queue.enqueueWriteCoil(2, 14, true, (error) => resolve(error));
  });
  const pendingResult = new Promise((resolve) => {
    queue.enqueueWriteCoil(2, 15, true, (error) => resolve(error));
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.writes.length, 1);
  assert.equal(queue.isProcessing.get('floor_2'), true);
  assert.equal(queue.getQueueStatus().floor_2.activeCommand.type, 'WRITE');

  const [activeError, pendingError] = await Promise.all([activeResult, pendingResult]);
  assert.equal(activeError.code, 'PLC_COMMAND_UNKNOWN');
  assert.equal(activeError.outcome, 'UNKNOWN');
  assert.equal(pendingError.code, 'PLC_NOT_CONNECTED');
  assert.equal(calls.writes.length, 1);
  queue.destroy();
});

test('CommandQueue uses a separate verification timeout for relay transactions', async () => {
  const { queue, dependencies, calls } = createQueue();
  queue.executionTimeoutMs = 100;
  queue.verificationTimeoutMs = 10;
  let settleRead;
  dependencies.plcManager.readRegisters = () => new Promise((resolve, reject) => {
    settleRead = reject;
  });
  dependencies.plcManager.requestReconnect = (...args) => {
    calls.reconnects.push(args);
    dependencies.plcManager.clients.get('floor_2').connected = false;
    setTimeout(() => settleRead(plcError('socket closed', 'PLC_CONNECTION_LOST')), 30);
    return true;
  };
  const resultPromise = new Promise((resolve) => {
    queue.enqueueTransaction(2, [{
      type: 'WRITE_COIL',
      address: 14,
      value: true,
      verify: {
        startAddress: 100,
        count: 2,
        registerIndex: 1,
        bitIndex: 0,
        expected: true
      }
    }], (error) => resolve(error));
  });

  const error = await resultPromise;
  assert.equal(error.code, 'PLC_COMMAND_UNKNOWN');
  assert.equal(error.outcome, 'UNKNOWN');
  assert.equal(calls.reconnects.length, 1);
  assert.deepEqual(calls.writes.map((args) => args.slice(0, 4)), [
    ['coil', 2, 14, true]
  ]);
  queue.destroy();
});

test('CommandQueue reports missing floor and paused queue errors through callback', async () => {
  const { queue } = createQueue();

  await assert.rejects(
    enqueueAndWait(queue, 'enqueueWriteCoil', 3, 14, true),
    /Floor 3 not configured/
  );

  queue.isPaused.set('floor_2', true);
  await assert.rejects(
    enqueueAndWait(queue, 'enqueueWriteCoil', 2, 14, true),
    /Queue paused \(PLC disconnected\)/
  );
  queue.destroy();
});

test('CommandQueue prioritizes writes and avoids duplicate reads', () => {
  const { queue } = createQueue();
  queue.isProcessing.set('floor_2', true);

  const readCommand = queue.enqueueReadHoldingRegisters(2);
  assert.equal(queue.enqueueReadHoldingRegisters(2), null);
  const writeCommand = queue.enqueueWriteCoil(2, 14, true);
  const queued = queue.queues.get('floor_2');

  assert.equal(queued[0], writeCommand);
  assert.equal(queued[1], readCommand);
  queue.destroy();
});

test('CommandQueue keeps multiple writes in FIFO order ahead of pending reads', () => {
  const { queue } = createQueue();
  queue.isProcessing.set('floor_2', true);

  const readCommand = queue.enqueueReadHoldingRegisters(2);
  const firstWrite = queue.enqueueWriteCoil(2, 14, true);
  const secondWrite = queue.enqueueWriteCoil(2, 15, true);
  const queued = queue.queues.get('floor_2');

  assert.deepEqual(queued, [firstWrite, secondWrite, readCommand]);
  queue.destroy();
});

test('CommandQueue coalesces reads while a read is in flight', () => {
  const { queue } = createQueue();
  const readKey = queue._readCommandKey(2, 'holding', 100, 2);
  queue.activeReadCommands.set(readKey, {
    type: 'READ',
    floor: 2,
    readKey
  });
  queue.activeReads.set('floor_2', true);

  assert.equal(queue.enqueueReadHoldingRegisters(2), null);
  assert.equal(queue.queues.get('floor_2').length, 0);
  queue.isProcessing.set('floor_2', true);
  const differentRange = queue.enqueueReadHoldingRegisters(2, 200, 4);
  assert.equal(differentRange.readKey, queue._readCommandKey(2, 'holding', 200, 4));
  assert.equal(queue.queues.get('floor_2').length, 1);
  queue.destroy();
});

test('CommandQueue coalesces only reads with matching register ranges', () => {
  const { queue } = createQueue();
  queue.isProcessing.set('floor_2', true);

  const first = queue.enqueueReadHoldingRegisters(2, 100, 2);
  const otherRange = queue.enqueueReadHoldingRegisters(2, 200, 4);
  const duplicate = queue.enqueueReadHoldingRegisters(2, 100, 2, () => {});

  assert.notEqual(first, otherRange);
  assert.equal(duplicate, first);
  assert.deepEqual(queue.queues.get('floor_2'), [first, otherRange]);
  queue.destroy();
});

test('CommandQueue lets connection reconciliation await an already queued READ', async () => {
  const { queue } = createQueue();
  queue.isProcessing.set('floor_2', true);
  const existingRead = queue.enqueueReadHoldingRegisters(2);
  const response = new Promise((resolve, reject) => {
    const sharedRead = queue.enqueueReadHoldingRegisters(
      2,
      100,
      2,
      (error, result) => (error ? reject(error) : resolve(result))
    );
    assert.equal(sharedRead, existingRead);
  });

  queue.isProcessing.set('floor_2', false);
  await queue.processQueue(2);

  assert.deepEqual(await response, [0, 0]);
  queue.destroy();
});

test('CommandQueue pauses polling and removes queued reads during relay restoration', () => {
  const { queue } = createQueue();
  queue.config.getPLCConfig = () => ({ dataRegisters: { startAddress: 100, count: 2 } });
  queue.enqueueReadHoldingRegisters = () => null;
  queue.queues.get('floor_2').push({ type: 'READ', floor: 2 });
  queue.pollingService.timers.set('floor_2', setTimeout(() => {}, 10000));

  const wasPolling = queue.prepareFloorForRelayRestore(2);

  assert.equal(wasPolling, true);
  assert.equal(queue.pollingService.timers.has('floor_2'), false);
  assert.equal(queue.queues.get('floor_2').some((command) => command.type === 'READ'), false);

  queue.resumeFloorPollingAfterRelayRestore(2, wasPolling);
  assert.equal(queue.pollingService.timers.has('floor_2'), true);
  queue.destroy();
});

test('CommandQueue marks the floor paused when a write loses PLC connection', async () => {
  const error = plcError('connection refused', 'PLC_CONNECTION_LOST');
  const { queue, dependencies, calls } = createQueue();
  dependencies.plcManager.writeCoil = async () => {
    throw error;
  };

  await assert.rejects(
    enqueueAndWait(queue, 'enqueueWriteCoil', 2, 14, true),
    (error) => error.code === 'PLC_COMMAND_UNKNOWN' && error.outcome === 'UNKNOWN'
  );

  assert.equal(queue.isPaused.get('floor_2'), true);
  assert.equal(calls.reconnects.length, 1);
  assert.equal(calls.reconnects[0][0], 2);
  queue.destroy();
});

test('CommandQueue distinguishes an in-flight unknown WRITE from pending cancelled WRITEs', async () => {
  const { queue, dependencies } = createQueue();
  dependencies.plcManager.writeCoil = async () => {
    throw plcError('connection refused', 'PLC_CONNECTION_LOST');
  };
  const inFlight = new Promise((resolve) => {
    queue.enqueueWriteCoil(2, 14, true, (error) => resolve(error));
  });
  const pending = new Promise((resolve) => {
    queue.enqueueWriteCoil(2, 15, true, (error) => resolve(error));
  });

  const [inFlightError, pendingError] = await Promise.all([inFlight, pending]);

  assert.equal(inFlightError.outcome, 'UNKNOWN');
  assert.equal(pendingError.outcome, 'FAILED');
  assert.equal(pendingError.code, 'PLC_NOT_CONNECTED');
  assert.equal(queue.queues.get('floor_2').length, 0);
  queue.destroy();
});

test('CommandQueue keeps PLC floors independent while another floor is blocked', async () => {
  const { queue, dependencies, calls } = createQueue();
  queue.addFloor(3);
  dependencies.plcManager.clients.set('floor_3', { connected: true });
  let releaseFloorTwo;
  const floorTwoGate = new Promise((resolve) => {
    releaseFloorTwo = resolve;
  });
  dependencies.plcManager.writeCoil = async (floor, address, value) => {
    calls.writes.push(['coil', floor, address, value]);
    if (floor === 2) await floorTwoGate;
    return true;
  };
  const floorTwoResult = new Promise((resolve) => {
    queue.enqueueWriteCoil(2, 14, true, (error) => resolve(error || 'done'));
  });
  const floorThreeResult = new Promise((resolve) => {
    queue.enqueueWriteCoil(3, 20, true, (error) => resolve(error || 'done'));
  });

  assert.equal(await floorThreeResult, 'done');
  assert.equal(queue.isProcessing.get('floor_2'), true);
  assert.equal(queue.isProcessing.get('floor_3'), false);
  releaseFloorTwo();
  assert.equal(await floorTwoResult, 'done');
  queue.destroy();
});

test('CommandQueue continues processing after a non-connection command error', async () => {
  const { queue, dependencies, calls } = createQueue();
  const results = [];
  let writeCount = 0;
  dependencies.plcManager.writeCoil = async (...args) => {
    calls.writes.push(['coil', ...args]);
    writeCount += 1;
    if (writeCount === 1) throw new Error('Modbus exception');
    return true;
  };
  queue.queues.set('floor_2', [
    {
      type: 'WRITE',
      floor: 2,
      commandType: 'writeCoil',
      address: 14,
      value: false,
      callback: (error) => results.push(error?.message ?? 'first succeeded')
    },
    {
      type: 'WRITE',
      floor: 2,
      commandType: 'writeCoil',
      address: 15,
      value: true,
      callback: (error) => results.push(error?.message ?? 'second succeeded')
    }
  ]);

  await queue.processQueue(2);

  assert.deepEqual(results, ['Modbus exception', 'second succeeded']);
  assert.deepEqual(calls.writes.map((args) => args.slice(0, 4)), [
    ['coil', 2, 14, false],
    ['coil', 2, 15, true]
  ]);
  assert.equal(queue.isPaused.get('floor_2'), false);
  queue.destroy();
});

test('CommandQueue keeps the connection after one READ timeout and resets the streak on success', async () => {
  const { queue, dependencies, calls } = createQueue();
  let readCount = 0;
  dependencies.plcManager.readRegisters = async () => {
    readCount += 1;
    if (readCount === 1) throw plcError('Req timed out', 'PLC_REQUEST_TIMEOUT');
    return [0, 0];
  };
  const read = () => new Promise((resolve) => {
    queue.enqueueReadHoldingRegisters(2, 100, 2, (error, result) => resolve({ error, result }));
  });

  const firstResult = await read();
  assert.match(firstResult.error.message, /Req timed out/);
  assert.equal(dependencies.plcManager.getConnectionStatus(2).connected, true);
  assert.deepEqual(calls.reconnects, []);

  const secondResult = await read();
  assert.deepEqual(secondResult.result, [0, 0]);
  assert.equal(queue.consecutiveReadTimeouts.has('floor_2'), false);
  assert.deepEqual(calls.reconnects, []);
  queue.destroy();
});

test('CommandQueue requests reconnect after two consecutive READ timeouts', async () => {
  const { queue, dependencies, calls } = createQueue();
  dependencies.plcManager.readRegisters = async () => {
    throw plcError('Req timed out', 'PLC_REQUEST_TIMEOUT');
  };
  const read = () => new Promise((resolve) => {
    queue.enqueueReadHoldingRegisters(2, 100, 2, (error) => resolve(error));
  });

  const firstError = await read();
  assert.match(firstError.message, /Req timed out/);
  assert.equal(calls.reconnects.length, 0);

  const secondError = await read();
  assert.match(secondError.message, /Req timed out/);
  assert.equal(calls.reconnects.length, 1);
  assert.equal(calls.reconnects[0][0], 2);
  assert.equal(queue.isPaused.get('floor_2'), true);
  assert.deepEqual(calls.writes, []);
  queue.destroy();
});

test('CommandQueue breaks the READ timeout streak on a different READ error', async () => {
  const { queue, dependencies, calls } = createQueue();
  const errors = [
    plcError('Req timed out', 'PLC_REQUEST_TIMEOUT'),
    plcError('Modbus exception', 'PLC_PROTOCOL_ERROR'),
    plcError('Req timed out', 'PLC_REQUEST_TIMEOUT')
  ];
  dependencies.plcManager.readRegisters = async () => {
    const error = errors.shift();
    if (error) throw error;
    return [0, 0];
  };
  const read = () => new Promise((resolve) => {
    queue.enqueueReadHoldingRegisters(2, 100, 2, (error) => resolve(error));
  });

  assert.match((await read()).message, /Req timed out/);
  assert.match((await read()).message, /Modbus exception/);
  assert.match((await read()).message, /Req timed out/);
  assert.equal(calls.reconnects.length, 0);
  assert.equal(queue.consecutiveReadTimeouts.get('floor_2'), 1);
  queue.destroy();
});

test('CommandQueue connection loss fails queued writes and clears pending commands', () => {
  const { queue } = createQueue();
  const callbackErrors = [];
  const pendingCommands = [
    { type: 'READ', floor: 2, commandId: 'read-cmd' },
    { type: 'WRITE', commandId: 'write-cmd', callback: (error) => callbackErrors.push(error.message) }
  ];

  queue._handleConnectionTimeout(2, 'floor_2', pendingCommands);

  assert.equal(queue.isPaused.get('floor_2'), true);
  assert.deepEqual(pendingCommands, []);
  assert.deepEqual(callbackErrors, [
    'Floor 2 PLC is disconnected (command write-cmd)'
  ]);
  queue.destroy();
});

test('CommandQueue rejects writes when the queue limit is reached', () => {
  const { queue } = createQueue();
  queue.maxQueueLength = 1;
  queue.isProcessing.set('floor_2', true);
  const errors = [];

  queue.enqueueWriteCoil(2, 14, true, (error) => errors.push(error));
  queue.enqueueWriteCoil(2, 15, true, (error) => errors.push(error));

  assert.equal(queue.queues.get('floor_2').length, 1);
  assert.equal(errors[0].code, 'COMMAND_QUEUE_FULL');
  queue.destroy();
});

test('CommandQueue fails pending commands on disconnect without retaining reads', () => {
  const { queue } = createQueue();
  queue.isProcessing.set('floor_2', true);
  const errors = [];
  queue.queues.set('floor_2', [
    { type: 'READ', floor: 2 },
    { type: 'WRITE', commandId: 'pending-write', callback: (error) => errors.push(error) }
  ]);

  queue.handlePLCDisconnect(2, new Error('socket closed'));

  assert.equal(queue.isPaused.get('floor_2'), true);
  assert.equal(queue.queues.get('floor_2').length, 0);
  assert.equal(errors[0].code, 'PLC_CONNECTION_LOST');
  assert.equal(errors[0].outcome, 'FAILED');
  assert.match(errors[0].message, /pending-write/);
  queue.destroy();
});

test('CommandQueue runs a transaction atomically before later commands', async () => {
  const { queue, calls } = createQueue();
  queue.isProcessing.set('floor_2', true);
  let transactionResult;

  const transaction = queue.enqueueTransaction(2, [{
    type: 'WRITE_COIL',
    address: 14,
    value: false,
    verify: {
      startAddress: 100,
      count: 2,
      registerIndex: 1,
      bitIndex: 0,
      expected: false
    }
  }], (error, result) => {
    if (error) throw error;
    transactionResult = result;
  });
  queue.enqueueWriteCoil(2, 15, true);

  queue.isProcessing.set('floor_2', false);
  await queue.processQueue(2);

  assert.deepEqual(calls.writes.map((args) => args.slice(0, 4)), [
    ['coil', 2, 14, false],
    ['coil', 2, 15, true]
  ]);
  assert.equal(transactionResult.commandId, transaction.commandId);
  assert.equal(transactionResult.status, 'VERIFIED');
  queue.destroy();
});

test('CommandQueue reports a mismatched transaction read-back as verify failure', async () => {
  const { queue, dependencies } = createQueue();
  dependencies.plcManager.readRegisters = async () => [0, 1];
  const result = new Promise((resolve) => {
    queue.enqueueTransaction(2, [{
      type: 'WRITE_COIL',
      address: 14,
      value: false,
      verify: {
        startAddress: 100,
        count: 2,
        registerIndex: 1,
        bitIndex: 0,
        expected: false
      }
    }], (error) => resolve(error));
  });

  const error = await result;
  assert.equal(error.code, 'PLC_VERIFY_FAILED');
  assert.equal(error.outcome, 'VERIFY_FAILED');
  queue.destroy();
});

test('CommandQueue stops an interlock transaction after connection loss without dispatching later writes', async () => {
  const { queue, dependencies, calls } = createQueue();
  let writeCount = 0;
  dependencies.plcManager.writeCoil = async (...args) => {
    writeCount += 1;
    calls.writes.push(['coil', ...args]);
    if (writeCount === 2) throw plcError('socket closed', 'PLC_CONNECTION_LOST');
    return true;
  };

  const transactionResult = new Promise((resolve) => {
    queue.enqueueTransaction(2, [
      {
        type: 'WRITE_COIL',
        address: 14,
        value: false,
        verify: {
          startAddress: 100,
          count: 2,
          registerIndex: 1,
          bitIndex: 0,
          expected: false
        }
      },
      {
        type: 'WRITE_COIL',
        address: 15,
        value: false,
        verify: {
          startAddress: 100,
          count: 2,
          registerIndex: 1,
          bitIndex: 1,
          expected: false
        }
      }
    ], (error, result) => resolve({ error, result }));
  });
  let laterWriteError;
  queue.enqueueWriteCoil(2, 16, true, (error) => {
    laterWriteError = error;
  });

  const { error, result } = await transactionResult;

  assert.equal(result, undefined);
  assert.equal(error.code, 'PLC_COMMAND_UNKNOWN');
  assert.equal(error.outcome, 'UNKNOWN');
  assert.equal(laterWriteError.code, 'PLC_NOT_CONNECTED');
  assert.equal(laterWriteError.outcome, 'FAILED');
  assert.deepEqual(calls.writes.map((args) => args[2]), [14, 15]);
  assert.equal(queue.unknownCommandCount, 1);
  queue.destroy();
});

test('CommandQueue applies and publishes each successful PLC snapshot', async () => {
  const { queue, calls } = createQueue();
  const snapshots = [];
  queue.config.getRoomsByFloor = () => [{ room: '201', mapping: { x_input: 0 } }];
  queue.setSnapshotHandler((snapshot) => snapshots.push(snapshot));

  await queue._executeRead({
    floor: 2,
    registerType: 'holding',
    startAddress: 100,
    count: 2,
    connectionGeneration: 1
  });

  assert.equal(calls.snapshots.length, 1);
  assert.equal(calls.snapshots[0].generation, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].floor, 2);
  queue.destroy();
});

test('CommandQueue does not publish a READ from an obsolete connection generation', async () => {
  const { queue, calls, dependencies } = createQueue();
  dependencies.plcManager.getConnectionStatus = () => ({
    connected: true,
    generation: 2
  });

  await queue._executeRead({
    floor: 2,
    registerType: 'holding',
    startAddress: 100,
    count: 2,
    connectionGeneration: 1
  });

  assert.equal(calls.snapshots.length, 0);
  queue.destroy();
});
