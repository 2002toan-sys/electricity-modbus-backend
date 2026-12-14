import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { PLCManager } = await import('./plcManager.js');
after(cleanup);

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.writable = true;
    this.connectionOptions = null;
  }

  setKeepAlive() {}

  setTimeout(timeout) {
    this.timeout = timeout;
  }

  connect(options) {
    this.connectionOptions = options;
  }

  destroy() {
    this.destroyed = true;
    this.writable = false;
  }
}

const createPLCManager = (configOverrides = {}) => {
  const calls = { sockets: [], modbus: [], logs: [], timers: [], clearedTimers: [] };
  const commandQueue = {
    processedFloors: [],
    disconnectedFloors: [],
    processQueue(floor) {
      this.processedFloors.push(floor);
    },
    handlePLCDisconnect(floor, error) {
      this.disconnectedFloors.push([floor, error.message]);
    },
    addFloor() {},
    refreshFloorPolling() {},
    removeFloor() {}
  };
  const config = {
    plcs: [],
    reconnect: { initialDelay: 100, maxDelay: 1000, backoffMultiplier: 2 },
    ...configOverrides
  };
  const manager = new PLCManager({
    createSocket: () => {
      const socket = new FakeSocket();
      calls.sockets.push(socket);
      return socket;
    },
    createModbusClient: (socket, slaveId, timeout) => {
      const client = {
        writeSingleCoil: async (...args) => calls.modbus.push(['writeCoil', ...args]),
        writeSingleRegister: async (...args) => calls.modbus.push(['writeRegister', ...args]),
        readCoils: async (...args) => ({
          response: { body: { valuesAsArray: ['coil', ...args] } }
        }),
        readHoldingRegisters: async (...args) => ({
          response: { body: { valuesAsArray: ['register', ...args] } }
        })
      };
      calls.modbus.push(['createClient', slaveId, timeout]);
      return client;
    },
    config,
    logger: {
      info: (...args) => calls.logs.push(['info', ...args]),
      warn: (...args) => calls.logs.push(['warn', ...args])
    },
    getCommandQueue: async () => commandQueue,
    setTimeoutFn: (callback, delay) => {
      const timer = { callback, delay };
      calls.timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => calls.clearedTimers.push(timer),
    randomFn: () => 0.5
  });

  return { manager, config, commandQueue, calls };
};

test('PLCManager connects a floor and exposes its Modbus client', async () => {
  const plcConfig = { floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 };
  const { manager, commandQueue, calls } = createPLCManager({ plcs: [plcConfig] });

  const initialization = manager.initialize();
  const socket = calls.sockets[0];
  assert.deepEqual(socket.connectionOptions, { host: plcConfig.ip, port: plcConfig.port });
  assert.equal(manager.getConnectionStatus(2).lifecycleState, 'connecting');
  socket.emit('connect');
  await initialization;

  assert.deepEqual(commandQueue.processedFloors, [2]);
  assert.equal(manager.getConnectionStatus(2).connected, true);
  assert.equal(manager.getConnectionStatus(2).lifecycleState, 'connected');
  assert.equal(manager.getClient(2), manager.clients.get('floor_2').client);
  assert.deepEqual(calls.modbus[0], ['createClient', 1, 1000]);
});

test('PLCManager runs the connection handler before resuming the command queue', async () => {
  const { manager, commandQueue, calls } = createPLCManager({
    plcs: [{ floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 }]
  });
  const events = [];
  commandQueue.processQueue = (floor) => events.push(['processQueue', floor]);
  manager.setConnectedHandler(async (floor) => events.push(['connectedHandler', floor]));

  const initialization = manager.initialize();
  calls.sockets[0].emit('connect');
  await initialization;

  assert.deepEqual(events, [
    ['connectedHandler', 2],
    ['processQueue', 2]
  ]);
});

test('PLCManager delegates Modbus operations and returns register values', async () => {
  const { manager, calls } = createPLCManager();
  manager.connectPLC({ floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 });
  calls.sockets[0].emit('connect');

  await manager.writeCoil(2, 10, true);
  await manager.writeRegister(2, 100, 4);
  assert.deepEqual(await manager.readCoils(2, 10, 1), ['coil', 10, 1]);
  assert.deepEqual(await manager.readRegisters(2, 100, 2), ['register', 100, 2]);
  assert.deepEqual(calls.modbus.slice(1), [
    ['writeCoil', 10, true],
    ['writeRegister', 100, 4]
  ]);
});

test('PLCManager rejects Modbus access from an obsolete connection generation', async () => {
  const { manager, calls } = createPLCManager();
  const connection = manager.connectPLC({
    floor: 2,
    ip: '192.0.2.10',
    port: 502,
    slaveId: 1,
    timeout: 1000
  });
  calls.sockets[0].emit('connect');
  await connection;

  await assert.rejects(
    manager.writeCoil(2, 10, true, manager.getConnectionStatus(2).generation - 1),
    (error) => error.code === 'PLC_GENERATION_CHANGED' && error.outcome === 'UNKNOWN'
  );
  assert.deepEqual(calls.modbus.slice(1), []);
  await manager.destroy();
});

test('PLCManager normalizes transport failures into stable PLC error codes', async () => {
  const { manager } = createPLCManager();
  manager.clients.set('floor_2', {
    client: {
      readHoldingRegisters: async () => {
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }
    },
    connected: true,
    socket: { destroyed: false, writable: true },
    generation: 1
  });

  await assert.rejects(
    manager.readRegisters(2, 100, 2),
    (error) => error.code === 'PLC_CONNECTION_LOST'
  );
  await manager.destroy();
});

test('PLCManager schedules reconnect with configured backoff on socket close', async () => {
  const { manager, commandQueue, calls } = createPLCManager({
    reconnect: { initialDelay: 100, maxDelay: 500, backoffMultiplier: 2 }
  });
  const plcConfig = { floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 };

  const connection = manager.connectPLC(plcConfig);
  const connectionTimer = calls.timers.find((timer) => timer.delay === plcConfig.timeout);
  calls.sockets[0].emit('close');
  await connection;

  const reconnectTimer = calls.timers.find((timer) => timer.delay === 100);
  assert.ok(reconnectTimer);
  assert.equal(manager.getConnectionStatus(2).connected, false);
  assert.equal(manager.getConnectionStatus(2).lifecycleState, 'reconnecting');
  assert.equal(manager.getConnectionStatus(2).isReconnecting, true);
  assert.equal(manager.getConnectionStatus(2).reconnectDelay, 200);
  assert.deepEqual(commandQueue.disconnectedFloors, [[2, 'Floor 2 socket closed']]);
  await manager.destroy();
  assert.ok(calls.clearedTimers.includes(connectionTimer));
  assert.ok(calls.clearedTimers.includes(reconnectTimer));
});

test('PLCManager ignores delayed events from an obsolete socket generation', async () => {
  const { manager, calls } = createPLCManager();
  const plcConfig = { floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 };

  const oldConnection = manager.connectPLC(plcConfig);
  const oldSocket = calls.sockets[0];
  const oldCloseHandler = oldSocket.listeners('close')[0];

  manager.connectPLC(plcConfig);
  const currentSocket = calls.sockets[1];
  const currentTimer = manager.connectionTimers.get('floor_2');
  await oldCloseHandler();
  await oldConnection;
  assert.equal(manager.connectionTimers.get('floor_2'), currentTimer);
  currentSocket.emit('connect');

  assert.equal(manager.getConnectionStatus(2).connected, true);
  assert.equal(manager.connectionTimers.has('floor_2'), false);
  assert.notEqual(currentTimer, undefined);
  assert.equal(calls.timers.some((timer) => timer.delay === 100), false);
  await manager.destroy();
});

test('PLCManager times out a connection attempt and schedules reconnect', async () => {
  const { manager, calls } = createPLCManager();
  const plcConfig = { floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 };

  const connection = manager.connectPLC(plcConfig);
  assert.equal(calls.sockets[0].timeout, undefined);
  assert.deepEqual(calls.modbus[0], ['createClient', plcConfig.slaveId, plcConfig.timeout]);
  const connectionTimer = calls.timers.find((timer) => timer.delay === plcConfig.timeout);

  connectionTimer.callback();
  await connection;

  assert.equal(manager.getConnectionStatus(2).connected, false);
  assert.equal(calls.timers.some((timer) => timer.delay === 100), true);
  await manager.destroy();
});

test('PLCManager does not close an established socket on an idle timeout event', async () => {
  const { manager, calls } = createPLCManager({
    plcs: [{ floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 }]
  });
  const connection = manager.connectPLC({
    floor: 2,
    ip: '192.0.2.10',
    port: 502,
    slaveId: 1,
    timeout: 1000
  });
  const socket = calls.sockets[0];
  socket.emit('connect');
  await connection;

  socket.emit('timeout');

  assert.equal(socket.destroyed, false);
  assert.equal(manager.getConnectionStatus(2).connected, true);
  assert.equal(calls.timers.some((timer) => timer.delay === 100), false);
  await manager.destroy();
});

test('PLCManager only requests reconnect for the active PLC connection generation', () => {
  const { manager, calls } = createPLCManager();
  manager.connectPLC({
    floor: 2,
    ip: '192.0.2.10',
    port: 502,
    slaveId: 1,
    timeout: 1000
  });
  const socket = calls.sockets[0];
  socket.emit('connect');

  assert.equal(manager.requestReconnect(2, new Error('stale'), 0), false);
  assert.equal(socket.destroyed, false);
  assert.equal(manager.requestReconnect(2, new Error('repeated READ timeout'), 1), true);
  assert.equal(socket.destroyed, true);
  assert.equal(manager.getConnectionStatus(2).connected, false);
});

test('PLCManager resets reconnect backoff only after the stable window', async () => {
  const { manager, calls } = createPLCManager({
    reconnect: {
      initialDelay: 100,
      maxDelay: 1000,
      backoffMultiplier: 2,
      stableWindow: 50
    }
  });
  const plcConfig = { floor: 2, ip: '192.0.2.10', port: 502, slaveId: 1, timeout: 1000 };

  const firstConnection = manager.connectPLC(plcConfig);
  calls.sockets[0].emit('close');
  await firstConnection;
  const reconnectTimer = calls.timers.find((timer) => timer.delay === 100);
  const reconnectAttempt = reconnectTimer.callback();
  calls.sockets[1].emit('connect');
  await reconnectAttempt;

  assert.equal(manager.reconnectDelays.get('floor_2'), 200);
  const stableTimer = calls.timers.find((timer) => timer.delay === 50);
  stableTimer.callback();
  assert.equal(manager.reconnectDelays.has('floor_2'), false);

  await manager.destroy();
});

test('PLCManager rejects client access until a floor is connected', () => {
  const { manager } = createPLCManager();

  assert.throws(() => manager.getClient(2), /Floor 2 not initialized/);

  manager.clients.set('floor_2', {
    client: {},
    connected: false,
    socket: { destroyed: false, writable: true }
  });
  assert.throws(
    () => manager.getClient(2),
    (error) => error.code === 'PLC_NOT_CONNECTED' && /Floor 2 port not open/.test(error.message)
  );
});
