import Modbus from 'jsmodbus';
import net from 'node:net';
import config from '../utils/configLoader.js';
import logger from '../utils/logger.js';

let commandQueue;

export const PLC_ERROR_CODES = Object.freeze({
  NOT_CONNECTED: 'PLC_NOT_CONNECTED',
  CONNECTION_LOST: 'PLC_CONNECTION_LOST',
  REQUEST_TIMEOUT: 'PLC_REQUEST_TIMEOUT',
  GENERATION_CHANGED: 'PLC_GENERATION_CHANGED',
  PROTOCOL_ERROR: 'PLC_PROTOCOL_ERROR',
  VERIFY_FAILED: 'PLC_VERIFY_FAILED'
});

function normalizePLCError(error, floor) {
  if (typeof error?.code === 'string' && error.code.startsWith('PLC_')) return error;
  const message = error?.message || `PLC floor ${floor} request failed`;
  const code = String(error?.code || '').toUpperCase();
  const text = message.toLowerCase();
  let normalizedCode = PLC_ERROR_CODES.PROTOCOL_ERROR;
  if (['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_TIMEOUT'].includes(code) ||
      text.includes('timed out') || text.includes('timeout')) {
    normalizedCode = PLC_ERROR_CODES.REQUEST_TIMEOUT;
  } else if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTCONN'].includes(code) ||
      text.includes('not connected') || text.includes('port not open') ||
      text.includes('socket closed') || text.includes('socket destroyed') ||
      text.includes('connection lost')) {
    normalizedCode = text.includes('not connected') || text.includes('port not open')
      ? PLC_ERROR_CODES.NOT_CONNECTED
      : PLC_ERROR_CODES.CONNECTION_LOST;
  }
  return Object.assign(new Error(message, { cause: error }), {
    code: normalizedCode
  });
}

async function getCommandQueue() {
  if (!commandQueue) {
    try {
      commandQueue = (await import('./commandQueue.js')).default;
    } catch (error) {
      logger.warn(`PLCManager: cannot import commandQueue: ${error.message}`);
      throw error;
    }
  }
  return commandQueue;
}

export class PLCManager {
  constructor({
    createSocket,
    createModbusClient,
    config,
    logger,
    getCommandQueue,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    randomFn = Math.random
  }) {
    this.createSocket = createSocket;
    this.createModbusClient = createModbusClient;
    this.config = config;
    this.logger = logger;
    this.getCommandQueue = getCommandQueue;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.randomFn = randomFn;
    this.clients = new Map();         // floor_N -> { socket, client, config, connected, lastError }
    this.reconnectTimers = new Map(); // floor_N -> timerId
    this.connectionTimers = new Map(); // floor_N -> timerId
    this.stableTimers = new Map();    // floor_N -> timerId
    this.connectionResolvers = new Map();
    this.reconnectDelays = new Map(); // floor_N -> current backoff delay (ms)
    this.isReconnecting = new Map();  // floor_N -> boolean
    this.connectionGenerations = new Map();
    this.connectedHandler = null;
    this.stopped = false;
  }

  setConnectedHandler(handler) {
    this.connectedHandler = handler;
  }

  // ─── Initialization ────────────────────────────────────────────────────────

  async initialize() {
    await Promise.allSettled(this.config.plcs.map(plcConfig => this.connectPLC(plcConfig)));
    this.logger.info(`All PLCs initialized (${this.config.plcs.length} configured)`);
  }

  // ─── Connection Management ─────────────────────────────────────────────────

  connectPLC(plcConfig) {
    return new Promise(resolve => {
      this.stopped = false;
      const key = `floor_${plcConfig.floor}`;
      const reconnectTimer = this.reconnectTimers.get(key);
      if (reconnectTimer) this.clearTimeoutFn(reconnectTimer);
      this.reconnectTimers.delete(key);
      this.isReconnecting.delete(key);
      const generation = (this.connectionGenerations.get(key) || 0) + 1;
      this.connectionGenerations.set(key, generation);
      this.connectionResolvers.get(key)?.();
      this._clearConnectionTimer(key);
      this._clearStableTimer(key);
      this.connectionResolvers.set(key, resolve);
      const settle = () => {
        if (this.connectionResolvers.get(key) === resolve) {
          this.connectionResolvers.delete(key);
        }
        resolve();
      };

      // Tear down existing socket if any
      const existing = this.clients.get(key);
      if (existing?.socket) this._destroySocket(existing.socket);

      const socket = this.createSocket();
      const client = this.createModbusClient(socket, plcConfig.slaveId, plcConfig.timeout);

      this.clients.set(key, {
        socket,
        client,
        config: plcConfig,
        connected: false,
        connecting: true,
        lastError: null,
        generation
      });

      socket.setKeepAlive(true, 10000);
      const connectionTimer = this.setTimeoutFn(() => {
        if (this.connectionTimers.get(key) === connectionTimer) {
          this.connectionTimers.delete(key);
        }
        const entry = this.clients.get(key);
        if (!this._isCurrentConnection(key, socket, generation) || entry?.connected) return;
        if (entry) {
          entry.lastError = `Connection timed out after ${plcConfig.timeout}ms`;
          entry.connecting = false;
        }
        this.logger.warn(`Floor ${plcConfig.floor}: connection timed out`);
        this.scheduleReconnect(plcConfig);
        this._destroySocket(socket);
        settle();
      }, plcConfig.timeout);
      this.connectionTimers.set(key, connectionTimer);

      socket.once('connect', async () => {
        const entry = this.clients.get(key);
        if (!this._isCurrentConnection(key, socket, generation) || !entry) {
          this._destroySocket(socket);
          settle();
          return;
        }
        this._clearConnectionTimer(key);
        entry.connected = true;
        entry.connecting = false;
        this._scheduleStableConnectionReset(key, generation);
        this.logger.info(`Connected to PLC Floor ${plcConfig.floor} (${plcConfig.ip}:${plcConfig.port})`);
        try {
          const q = await this.getCommandQueue();
          if (!this._isCurrentConnection(key, socket, generation)) return;
          if (this.connectedHandler) {
            try {
              await this.connectedHandler(plcConfig.floor);
            } catch (error) {
              this.logger.error(
                `PLC Floor ${plcConfig.floor}: connection handler failed: ${error.message}`
              );
            }
          }
          if (this._isCurrentConnection(key, socket, generation)) {
            q?.processQueue(plcConfig.floor);
          }
        } catch (error) {
          this.logger.error(
            `PLC Floor ${plcConfig.floor}: failed to resume command queue: ${error.message}`
          );
        } finally {
          settle();
        }
      });

      socket.on('error', err => {
        if (!this._isCurrentConnection(key, socket, generation)) return;
        const entry = this.clients.get(key);
        if (entry) {
          entry.connected = false;
          entry.connecting = false;
          entry.lastError = err.message;
        }
        this.logger.warn(`Floor ${plcConfig.floor} socket error: ${err.message}`);
        this._handleConnectionLoss(
          plcConfig,
          socket,
          generation,
          normalizePLCError(err, plcConfig.floor)
        )
          .then(() => {
            if (this._isCurrentConnection(key, socket, generation)) socket.destroy();
          });
      });

      socket.once('close', async () => {
        if (!this._isCurrentConnection(key, socket, generation)) {
          settle();
          return;
        }
        this._clearConnectionTimer(key);
        const entry = this.clients.get(key);
        if (entry) {
          entry.connected = false;
          entry.connecting = false;
        }
        this._clearStableTimer(key);
        this.logger.warn(`Floor ${plcConfig.floor} socket closed`);
        await this._handleConnectionLoss(
          plcConfig,
          socket,
          generation,
          normalizePLCError(
            new Error(`Floor ${plcConfig.floor} socket closed`),
            plcConfig.floor
          )
        );
        this.scheduleReconnect(plcConfig);
        settle(); // resolve in case connection never succeeded
      });

      socket.connect({ host: plcConfig.ip, port: plcConfig.port });
    });
  }

  _isCurrentConnection(key, socket, generation) {
    const entry = this.clients.get(key);
    return entry?.socket === socket && entry.generation === generation;
  }

  async _handleConnectionLoss(plcConfig, socket, generation, error) {
    const key = `floor_${plcConfig.floor}`;
    if (!this._isCurrentConnection(key, socket, generation)) return;
    try {
      const queue = await this.getCommandQueue();
      if (!this._isCurrentConnection(key, socket, generation)) return;
      queue?.handlePLCDisconnect?.(
        plcConfig.floor,
        normalizePLCError(error, plcConfig.floor)
      );
    } catch (queueError) {
      this.logger.error(
        `PLC Floor ${plcConfig.floor}: failed to clear commands after disconnect: ${queueError.message}`
      );
    }
  }

  _scheduleStableConnectionReset(key, generation) {
    this._clearStableTimer(key);
    const stableWindow = this.config.reconnect?.stableWindow ?? 10000;
    const timer = this.setTimeoutFn(() => {
      if (this.stableTimers.get(key) !== timer) return;
      this.stableTimers.delete(key);
      const entry = this.clients.get(key);
      if (entry?.generation === generation && entry.connected) {
        this.reconnectDelays.delete(key);
      }
    }, stableWindow);
    this.stableTimers.set(key, timer);
  }

  _clearStableTimer(key) {
    const timer = this.stableTimers.get(key);
    if (timer) this.clearTimeoutFn(timer);
    this.stableTimers.delete(key);
  }

  _clearConnectionTimer(key) {
    const timer = this.connectionTimers.get(key);
    if (timer) this.clearTimeoutFn(timer);
    this.connectionTimers.delete(key);
  }

  scheduleReconnect(plcConfig) {
    const key = `floor_${plcConfig.floor}`;
    if (this.isReconnecting.get(key) || this.reconnectTimers.has(key)) return;

    this.isReconnecting.set(key, true);

    const {
      initialDelay = 2000,
      maxDelay = 30000,
      backoffMultiplier = 1.5,
      jitter = 0.2
    } =
      this.config.reconnect || {};
    const delay = this.reconnectDelays.get(key) || initialDelay;
    this.reconnectDelays.set(key, Math.min(delay * backoffMultiplier, maxDelay));
    const jitteredDelay = Math.max(0, Math.round(
      delay * (1 + ((this.randomFn() * 2 - 1) * jitter))
    ));

    this.logger.warn(`Floor ${plcConfig.floor}: Reconnecting in ${jitteredDelay}ms`);

    const timer = this.setTimeoutFn(async () => {
      if (this.reconnectTimers.get(key) !== timer) return;
      this.reconnectTimers.delete(key);
      this.isReconnecting.delete(key);
      this.logger.info(`Reconnect attempt: Floor ${plcConfig.floor}`);
      await this.connectPLC(plcConfig);
    }, jitteredDelay);

    this.reconnectTimers.set(key, timer);
  }

  requestReconnect(floor, error, expectedGeneration) {
    const key = `floor_${floor}`;
    const entry = this.clients.get(key);
    if (
      this.stopped ||
      !entry?.socket ||
      (expectedGeneration !== undefined && entry.generation !== expectedGeneration)
    ) {
      return false;
    }

    entry.connected = false;
    entry.connecting = false;
    entry.lastError = error?.message || 'Reconnect requested';
    this.logger.warn(`Floor ${floor}: reconnect requested: ${entry.lastError}`);

    if (entry.socket.destroyed) this.scheduleReconnect(entry.config);
    else entry.socket.destroy();
    return true;
  }

  async reconfigurePLC(plcConfig) {
    const key = `floor_${plcConfig.floor}`;
    const reconnectTimer = this.reconnectTimers.get(key);
    if (reconnectTimer) this.clearTimeoutFn(reconnectTimer);
    this.reconnectTimers.delete(key);
    this.isReconnecting.delete(key);
    this.reconnectDelays.delete(key);
    this.connectionResolvers.get(key)?.();
    this.connectionResolvers.delete(key);
    this._clearConnectionTimer(key);
    this._clearStableTimer(key);

    const existing = this.clients.get(key);
    if (existing?.socket) this._destroySocket(existing.socket);
    this.clients.delete(key);
    this.connectionGenerations.set(key, (this.connectionGenerations.get(key) || 0) + 1);

    const queue = await this.getCommandQueue();
    queue?.addFloor(plcConfig.floor);
    queue?.refreshFloorPolling(plcConfig.floor);

    this.logger.info(`PLC Floor ${plcConfig.floor}: applying updated connection settings`);
    this.connectPLC(plcConfig);
    return { floor: plcConfig.floor, status: 'reconnecting' };
  }

  async disconnectPLC(floor) {
    const key = `floor_${floor}`;
    const reconnectTimer = this.reconnectTimers.get(key);
    if (reconnectTimer) this.clearTimeoutFn(reconnectTimer);
    this.reconnectTimers.delete(key);
    this.isReconnecting.delete(key);
    this.reconnectDelays.delete(key);
    this.connectionResolvers.get(key)?.();
    this.connectionResolvers.delete(key);
    this._clearConnectionTimer(key);
    this._clearStableTimer(key);

    const existing = this.clients.get(key);
    if (existing?.socket) this._destroySocket(existing.socket);
    this.clients.delete(key);
    this.connectionGenerations.set(key, (this.connectionGenerations.get(key) || 0) + 1);

    const queue = await this.getCommandQueue();
    queue?.removeFloor(floor);
  }

  _destroySocket(socket) {
    try {
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
    } catch { /* ignore */ }
  }

  // ─── Client Access ─────────────────────────────────────────────────────────

  getClient(floor, expectedGeneration) {
    const entry = this.clients.get(`floor_${floor}`);
    if (!entry?.client) {
      throw Object.assign(new Error(`Floor ${floor} not initialized`), {
        code: PLC_ERROR_CODES.NOT_CONNECTED
      });
    }
    if (expectedGeneration !== undefined && entry.generation !== expectedGeneration) {
      throw Object.assign(
        new Error(`Floor ${floor} PLC connection generation changed`),
        { code: PLC_ERROR_CODES.GENERATION_CHANGED, outcome: 'UNKNOWN' }
      );
    }
    if (!entry.connected || entry.socket.destroyed || !entry.socket.writable) {
      entry.connected = false;
      entry.connecting = false;
      throw Object.assign(new Error(`Floor ${floor} port not open`), {
        code: PLC_ERROR_CODES.NOT_CONNECTED
      });
    }
    return entry.client;
  }

  // ─── Modbus Operations ─────────────────────────────────────────────────────

  async _performRequest(floor, expectedGeneration, operation) {
    try {
      return await operation(this.getClient(floor, expectedGeneration));
    } catch (error) {
      throw normalizePLCError(error, floor);
    }
  }

  async writeCoil(floor, address, value, expectedGeneration) {
    await this._performRequest(
      floor,
      expectedGeneration,
      (client) => client.writeSingleCoil(address, value)
    );
    return true;
  }

  async writeRegister(floor, address, value, expectedGeneration) {
    await this._performRequest(
      floor,
      expectedGeneration,
      (client) => client.writeSingleRegister(address, value)
    );
    return true;
  }

  async readCoils(floor, startAddress, count, expectedGeneration) {
    const resp = await this._performRequest(
      floor,
      expectedGeneration,
      (client) => client.readCoils(startAddress, count)
    );
    return resp.response.body.valuesAsArray;
  }

  async readRegisters(floor, startAddress, count, expectedGeneration) {
    const resp = await this._performRequest(
      floor,
      expectedGeneration,
      (client) => client.readHoldingRegisters(startAddress, count)
    );
    return resp.response.body.valuesAsArray;
  }

  // ─── Status ────────────────────────────────────────────────────────────────

  getConnectionStatus(floor) {
    const key = `floor_${floor}`;
    const entry = this.clients.get(key);
    if (!entry) {
      return {
        floor,
        connected: false,
        status: this.stopped ? 'Stopped' : 'Not initialized',
        lifecycleState: this.stopped ? 'stopped' : 'disconnected',
        isReconnecting: false,
        reconnectDelay: null,
        lastError: null
      };
    }
    const isReconnecting = this.isReconnecting.get(key) || false;
    return {
      floor,
      connected: entry.connected,
      status: entry.connected ? 'Connected' : 'Disconnected',
      lifecycleState: this.stopped
        ? 'stopped'
        : entry.connected
          ? 'connected'
          : entry.connecting
            ? 'connecting'
            : isReconnecting
              ? 'reconnecting'
              : 'disconnected',
      generation: entry.generation,
      isReconnecting,
      reconnectDelay: this.reconnectDelays.get(key) || null,
      lastError: entry.lastError
    };
  }

  getAllConnectionStatus() {
    return this.config.plcs.map(({ floor }) => this.getConnectionStatus(floor));
  }

  // ─── Cleanup ───────────────────────────────────────────────────────────────

  async destroy() {
    this.stopped = true;
    for (const key of this.clients.keys()) {
      this.connectionGenerations.set(key, (this.connectionGenerations.get(key) || 0) + 1);
      this.connectionResolvers.get(key)?.();
      this.connectionResolvers.delete(key);
      this._clearConnectionTimer(key);
      this._clearStableTimer(key);
    }
    for (const entry of this.clients.values()) {
      entry.connected = false;
      entry.lastError = 'PLCManager stopped';
      this._destroySocket(entry.socket);
    }
    for (const timer of this.reconnectTimers.values()) this.clearTimeoutFn(timer);
    this.reconnectTimers.clear();
    this.connectionResolvers.clear();
    this.reconnectDelays.clear();
    this.isReconnecting.clear();
    this.connectionGenerations.clear();
    this.clients.clear();
    this.logger.info('All PLC connections closed and cleaned up');
  }
}

export default new PLCManager({
  createSocket: () => new net.Socket(),
  createModbusClient: (socket, slaveId, timeout) => (
    new Modbus.client.TCP(socket, slaveId, timeout)
  ),
  config,
  logger,
  getCommandQueue
});