
import { randomUUID } from 'node:crypto';
import plcManager from './plcManager.js';
import { PollingService } from './pollingService.js';
import stateManager from './stateManager.js';
import config from '../utils/configLoader.js';
import logger from '../utils/logger.js';

const READ_TIMEOUT_RECONNECT_THRESHOLD = 2;
const CONNECTION_ERROR_CODES = new Set([
  'PLC_NOT_CONNECTED',
  'PLC_CONNECTION_LOST',
  'PLC_GENERATION_CHANGED'
]);

export class CommandQueue {
  constructor({ plcManager, stateManager, config, logger }) {
    this.plcManager = plcManager;
    this.stateManager = stateManager;
    this.config = config;
    this.logger = logger;
    this.queues = new Map();       // floor_N -> [commands]
    this.isProcessing = new Map(); // floor_N -> boolean
    this.isPaused = new Map();     // floor_N -> boolean
    this.activeReads = new Map();  // floor_N -> boolean
    this.activeReadCommands = new Map(); // floor:type:address:count -> command
    this.activeCommands = new Map(); // floor_N -> active command
    this.consecutiveReadTimeouts = new Map();

    this.maxQueueLength = this.config.commandQueue?.maxQueueLength ?? 100;
    this.queueDeadlineMs = this.config.commandQueue?.queueDeadlineMs ??
      this.config.commandQueue?.deadlineMs ?? 30000;
    this.executionTimeoutMs = this.config.commandQueue?.executionTimeoutMs ?? 10000;
    this.verificationTimeoutMs = this.config.commandQueue?.verificationTimeoutMs ?? 5000;
    this.snapshotHandler = null;
    this.rejectedCommandCount = 0;
    this.unknownCommandCount = 0;
    this.verifyFailedCommandCount = 0;
    this.pollingService = new PollingService({
      commandQueue: this,
      config: this.config,
      logger: this.logger
    });
    this._initFloors();
  }

  _notifyCommand(command, error, result) {
    const callbacks = [
      ...(command.callback ? [command.callback] : []),
      ...(command.callbacks || [])
    ];
    if (callbacks.length === 0) {
      if (error) this._rejectCommand(null, error);
      return;
    }
    if (error) this.rejectedCommandCount += 1;
    callbacks.forEach((callback) => {
      try {
        callback(error, result);
      } catch (callbackError) {
        this.logger.error(
          `Command ${command.commandId} callback failed: ${callbackError.message}`
        );
      }
    });
  }

  setSnapshotHandler(handler) {
    this.snapshotHandler = handler;
  }

  // ─── Initialization ────────────────────────────────────────────────────────

  _initFloors() {
    for (const { floor } of this.config.plcs) {
      this.addFloor(floor);
    }
    this.logger.info(`CommandQueue initialized for ${this.config.plcs.length} floors`);
  }

  addFloor(floor) {
    const key = `floor_${floor}`;
    if (this.queues.has(key)) return;
    this.queues.set(key, []);
    this.isProcessing.set(key, false);
    this.isPaused.set(key, false);
    this.activeReads.set(key, false);
  }

  removeFloor(floor) {
    const key = `floor_${floor}`;
    this.stopReadPolling(floor);
    const queue = this.queues.get(key) || [];
    this._failQueuedCommands(queue, this._createError(
      `Floor ${floor} PLC was removed`,
      'PLC_NOT_CONFIGURED',
      'FAILED'
    ));
    this.queues.delete(key);
    this.isProcessing.delete(key);
    this.isPaused.delete(key);
    this.activeReads.delete(key);
    for (const [readKey, command] of this.activeReadCommands) {
      if (command.floor === floor) this.activeReadCommands.delete(readKey);
    }
    this.activeCommands.delete(key);
    this.consecutiveReadTimeouts.delete(key);
    this.pollingService.skippedTicks.delete(key);
  }

  // ─── Enqueue READ ──────────────────────────────────────────────────────────

  enqueueReadHoldingRegisters(floor, startAddress = 100, count = 2, callback = null) {
    const key = `floor_${floor}`;
    const queue = this.queues.get(key);
    if (!queue) return null;
    if (this.plcManager.getConnectionStatus?.(floor)?.connected === false) return null;

    const readKey = this._readCommandKey(floor, 'holding', startAddress, count);
    const queuedRead = queue.find((command) => (
      command.type === 'READ' && command.readKey === readKey
    ));
    const activeRead = this.activeReadCommands.get(readKey);
    const existingRead = queuedRead || activeRead;
    if (existingRead) {
      if (callback) {
        existingRead.callbacks ||= [];
        existingRead.callbacks.push(callback);
      }
      return callback ? existingRead : null;
    }
    const command = this._createCommand({
      type: 'READ',
      floor,
      registerType: 'holding',
      startAddress,
      count,
      readKey,
      source: callback ? 'reconcile' : 'polling',
      callbacks: callback ? [callback] : []
    });
    this.logger.debug(
      `Queued READ command ${command.commandId} on ${command.plcId} from ${command.source}`
    );
    queue.push(command);
    this.processQueue(floor);
    return command;
  }

  _readCommandKey(floor, registerType, startAddress, count) {
    return `${floor}:${registerType}:${startAddress}:${count}`;
  }

  // ─── Enqueue WRITE ─────────────────────────────────────────────────────────

  enqueueWriteCoil(floor, address, value, callback = null) {
    return this._enqueueWrite(floor, 'writeCoil', address, value, callback);
  }

  enqueueWriteRegister(floor, address, value, callback = null) {
    return this._enqueueWrite(floor, 'writeRegister', address, value, callback);
  }

  _enqueueWrite(floor, commandType, address, value, callback, options = {}) {
    const key = `floor_${floor}`;

    if (!this.queues.has(key)) {
      this._rejectCommand(callback, this._createError(
        `Floor ${floor} not configured`,
        'PLC_NOT_CONFIGURED',
        'FAILED'
      ));
      return null;
    }

    if (this.plcManager.getConnectionStatus?.(floor)?.connected === false) {
      this._rejectCommand(callback, this._createError(
        `Floor ${floor} PLC is disconnected`,
        'PLC_NOT_CONNECTED',
        'FAILED'
      ));
      return null;
    }

    if (this.isPaused.get(key)) {
      const err = this._createError(
        `Floor ${floor}: Queue paused (PLC disconnected)`,
        'PLC_NOT_CONNECTED',
        'FAILED'
      );
      this.logger.warn(err.message);
      this._rejectCommand(callback, err);
      return null;
    }

    const queue = this.queues.get(key);
    if (queue.length >= this.maxQueueLength) {
      const error = this._createError(
        `Floor ${floor}: command queue is full`,
        'COMMAND_QUEUE_FULL',
        'FAILED'
      );
      this.logger.warn(error.message);
      this._rejectCommand(callback, error);
      return null;
    }

    const command = this._createCommand({
      type: 'WRITE',
      floor,
      commandType,
      address,
      value,
      source: options.source || 'api',
      correlationId: options.correlationId,
      callback
    });
    this._enqueueWriteCommand(command, queue);
    return command;
  }

  enqueueTransaction(floor, operations, callback = null, options = {}) {
    const key = `floor_${floor}`;
    if (!this.queues.has(key)) {
      this._rejectCommand(callback, this._createError(
        `Floor ${floor} not configured`,
        'PLC_NOT_CONFIGURED',
        'FAILED'
      ));
      return null;
    }
    if (
      !Array.isArray(operations) ||
      operations.length === 0 ||
      operations.some((operation) => (
        operation.type !== 'WRITE_COIL' ||
        !operation.verify ||
        !Number.isInteger(operation.verify.startAddress) ||
        !Number.isInteger(operation.verify.count) ||
        operation.verify.count < 1 ||
        !Number.isInteger(operation.verify.registerIndex) ||
        operation.verify.registerIndex < 0 ||
        operation.verify.registerIndex >= operation.verify.count ||
        !Number.isInteger(operation.verify.bitIndex) ||
        operation.verify.bitIndex < 0 ||
        operation.verify.bitIndex > 15 ||
        typeof operation.verify.expected !== 'boolean'
      ))
    ) {
      this._rejectCommand(callback, this._createError(
        'Transaction must contain verified coil writes',
        'INVALID_TRANSACTION',
        'FAILED'
      ));
      return null;
    }
    if (this.plcManager.getConnectionStatus?.(floor)?.connected === false || this.isPaused.get(key)) {
      this._rejectCommand(callback, this._createError(
        `Floor ${floor} PLC is disconnected`,
        'PLC_NOT_CONNECTED',
        'FAILED'
      ));
      return null;
    }

    const queue = this.queues.get(key);
    if (queue.length >= this.maxQueueLength) {
      this._rejectCommand(callback, this._createError(
        `Floor ${floor}: command queue is full`,
        'COMMAND_QUEUE_FULL',
        'FAILED'
      ));
      return null;
    }

    const command = this._createCommand({
      type: 'TRANSACTION',
      floor,
      operations,
      source: options.source || 'api',
      correlationId: options.correlationId,
      callback
    });
    this._enqueueWriteCommand(command, queue);
    return command;
  }

  _createCommand(command) {
    const createdAt = Date.now();
    return {
      ...command,
      commandId: randomUUID(),
      correlationId: command.correlationId || randomUUID(),
      plcId: `floor_${command.floor}`,
      createdAt,
      deadlineAt: createdAt + this.queueDeadlineMs,
      status: 'QUEUED'
    };
  }

  _enqueueWriteCommand(command, queue) {
    const firstReadIndex = queue.findIndex((queuedCommand) => queuedCommand.type === 'READ');
    if (firstReadIndex === -1) queue.push(command);
    else queue.splice(firstReadIndex, 0, command);
    this.logger.info(
      `Queued ${command.type} command ${command.commandId} (${command.correlationId}) ` +
      `on ${command.plcId} from ${command.source}; depth=${queue.length}`
    );
    this.processQueue(command.floor);
  }

  _createError(message, code, outcome) {
    return Object.assign(new Error(message), { code, outcome });
  }

  _rejectCommand(callback, error) {
    this.rejectedCommandCount += 1;
    if (callback) callback(error);
    else this.logger.warn(error.message);
  }

  // ─── Queue Processing ──────────────────────────────────────────────────────

  async processQueue(floor) {
    const key = `floor_${floor}`;
    if (this.isProcessing.get(key)) return;

    const queue = this.queues.get(key);
    if (!queue?.length) return;
    if (this.plcManager.getConnectionStatus?.(floor)?.connected === false) return;

    this.isProcessing.set(key, true);
    this.isPaused.set(key, false);

    try {
      while (queue.length > 0) {
        const command = queue.shift();
        if (Date.now() >= command.deadlineAt) {
          command.status = 'FAILED';
          command.completedAt = Date.now();
          const error = this._createError(
            `Command ${command.commandId} expired before dispatch`,
            'COMMAND_DEADLINE_EXCEEDED',
            'FAILED'
          );
          this.logger.warn(`Floor ${floor} command ${command.commandId} expired before dispatch`);
          this._notifyCommand(command, error);
          continue;
        }
        if (!this.plcManager.getConnectionStatus?.(floor)?.connected) {
          queue.unshift(command);
          this._handleConnectionTimeout(floor, key, queue);
          break;
        }
        command.connectionGeneration =
          this.plcManager.getConnectionStatus?.(floor)?.generation ?? 0;
        command.dispatchedAt = Date.now();
        command.status = 'EXECUTING';
        this.logger.debug(
          `Dispatching ${command.type} command ${command.commandId} on ${command.plcId}`
        );
        const activeCommand = {
          commandId: command.commandId,
          type: command.type,
          startedAt: new Date(command.dispatchedAt).toISOString()
        };
        this.activeCommands.set(key, activeCommand);
        try {
          if (command.type === 'READ') {
            this.activeReads.set(key, true);
            this.activeReadCommands.set(command.readKey, command);
          }
          let result;
          try {
            result = await this._execute(command);
          } finally {
            if (command.type === 'READ') {
              if (this.activeReadCommands.get(command.readKey) === command) {
                this.activeReadCommands.delete(command.readKey);
              }
              this.activeReads.set(key, [...this.activeReadCommands.values()]
                .some((activeRead) => activeRead.floor === floor));
            }
            if (this.activeCommands.get(key) === activeCommand) {
              this.activeCommands.delete(key);
            }
          }
          command.status = command.type === 'TRANSACTION' ? 'VERIFIED' : 'COMPLETED';
          command.completedAt = Date.now();
          command.durationMs = command.completedAt - command.dispatchedAt;
          this.consecutiveReadTimeouts.delete(key);
          if (command.type === 'WRITE' && command.callback) {
            command.callback(null, result);
          } else if (command.type === 'TRANSACTION' && command.callback) {
            command.callback(null, {
              commandId: command.commandId,
              correlationId: command.correlationId,
              status: command.status,
              durationMs: command.durationMs,
              operations: result
            });
          } else if (command.type === 'READ') {
            this._notifyCommand(command, null, result);
          }
        } catch (error) {
          if (this._handleCommandFailure(command, error, floor, key, queue)) break;
        }
      }

    } finally {
      if (this.queues.has(key)) {
        this.isProcessing.set(key, false);
        if (this.plcManager.getConnectionStatus?.(floor)?.connected) {
          this.isPaused.set(key, false);
        }
      }
    }
  }

  _handleConnectionTimeout(floor, key, queue) {
    this.logger.warn(`Floor ${floor}: PLC unavailable, pausing queue`);
    if (this.queues.has(key)) this.isPaused.set(key, true);
    if (this.activeReads.has(key)) this.activeReads.set(key, false);

    const error = this._createError(
      `Floor ${floor} PLC is disconnected`,
      'PLC_NOT_CONNECTED',
      'FAILED'
    );
    while (queue.length > 0) {
      const command = queue.shift();
      command.status = 'FAILED';
      command.completedAt = Date.now();
      this._notifyCommand(command, this._createError(
        `${error.message} (command ${command.commandId})`,
        error.code,
        error.outcome
      ));
    }
  }

  _handleCommandFailure(command, error, floor, key, queue = this.queues.get(key) || []) {
    const isReadTimeout = command.type === 'READ' && this._isTimeoutError(error);
    if (command.type === 'READ' && !isReadTimeout) {
      this.consecutiveReadTimeouts.delete(key);
    }

    if (
      isReadTimeout &&
      this.plcManager.getConnectionStatus?.(floor)?.connected !== false
    ) {
      const failures = (this.consecutiveReadTimeouts.get(key) || 0) + 1;
      this.consecutiveReadTimeouts.set(key, failures);
      command.status = 'FAILED';
      command.completedAt = Date.now();
      command.durationMs = command.completedAt - (command.dispatchedAt || command.createdAt);
      this.logger.warn(
        `Floor ${floor}: READ timed out (${failures}/${READ_TIMEOUT_RECONNECT_THRESHOLD})`
      );
      this._notifyCommand(command, error);

      if (failures < READ_TIMEOUT_RECONNECT_THRESHOLD) return false;

      this.consecutiveReadTimeouts.delete(key);
      this.isPaused.set(key, true);
      this.activeReads.set(key, false);
      this._failQueuedCommands(queue, this._createError(
        `Floor ${floor} PLC did not respond to consecutive READ commands`,
        'PLC_NOT_CONNECTED',
        'FAILED'
      ));
      if (!error.reconnectRequested) {
        this.plcManager.requestReconnect(floor, error, command.connectionGeneration);
      }
      return true;
    }

    const connection = this.plcManager.getConnectionStatus?.(floor);
    const isConnectionError = this._isConnectionError(error) ||
      (error.code === 'PLC_REQUEST_TIMEOUT' && connection?.connected === false) ||
      error.outcome === 'UNKNOWN' ||
      error.code === 'PLC_COMMAND_UNKNOWN';
    const outcomeUnknown = error.outcome === 'UNKNOWN' ||
      error.code === 'PLC_GENERATION_CHANGED' ||
      (isConnectionError && command.type !== 'READ');
    const dispatchedError = outcomeUnknown
      ? this._createError(error.message, 'PLC_COMMAND_UNKNOWN', 'UNKNOWN')
      : error;
    command.status = dispatchedError.outcome || 'FAILED';
    command.completedAt = Date.now();
    command.durationMs = command.completedAt - (command.dispatchedAt || command.createdAt);
    if (command.status === 'UNKNOWN') this.unknownCommandCount += 1;
    if (command.status === 'VERIFY_FAILED') this.verifyFailedCommandCount += 1;
    this.logger.error(
      `Floor ${floor}: ${command.type} command ${command.commandId} error: ${error.message}`
    );

    this._notifyCommand(command, dispatchedError);

    if (!isConnectionError) return false;
    if (error.code === 'PLC_GENERATION_CHANGED') {
      this._failQueuedCommands(queue, this._createError(
        'Command cancelled because its PLC connection generation changed',
        'PLC_NOT_CONNECTED',
        'FAILED'
      ));
      return true;
    }

    this.isPaused.set(key, true);
    this.activeReads.set(key, false);
    this._failQueuedCommands(queue, this._createError(
      `Floor ${floor} PLC connection lost: ${error.message}`,
      'PLC_NOT_CONNECTED',
      'FAILED'
    ));
    if (!error.reconnectRequested) {
      this.plcManager.requestReconnect(floor, error, command.connectionGeneration);
    }
    return true;
  }

  _failQueuedCommands(queue, error) {
    while (queue.length > 0) {
      const command = queue.shift();
      command.status = 'FAILED';
      command.completedAt = Date.now();
      this._notifyCommand(command, this._createError(
        `${error.message} (command ${command.commandId})`,
        error.code || 'PLC_CONNECTION_LOST',
        error.outcome || 'FAILED'
      ));
    }
  }

  handlePLCDisconnect(floor, error = new Error(`Floor ${floor} PLC disconnected`)) {
    const key = `floor_${floor}`;
    const queue = this.queues.get(key);
    if (!queue) return;

    this.consecutiveReadTimeouts.delete(key);
    this.isPaused.set(key, true);
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].type === 'READ') {
        const [command] = queue.splice(index, 1);
        if (command.callback || command.callbacks?.length) {
          this._notifyCommand(command, this._createError(
            `Floor ${floor} PLC disconnected (command ${command.commandId})`,
            error.code || 'PLC_CONNECTION_LOST',
            'FAILED'
          ));
        }
      }
    }
    this._failQueuedCommands(queue, error);
  }

  _isConnectionError(error) {
    return CONNECTION_ERROR_CODES.has(error.code);
  }

  _isTimeoutError(error) {
    return error.code === 'PLC_REQUEST_TIMEOUT';
  }

  // ─── Command Execution ─────────────────────────────────────────────────────

  async _awaitModbusRequest(request, command, timeoutMs, phase) {
    let timer;
    const requestPromise = Promise.resolve(request);
    const requestResult = requestPromise.then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    const timeoutResult = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const outcome = await Promise.race([requestResult, timeoutResult]);
    if (outcome.timedOut) {
      const error = this._createError(
        `PLC ${phase} timed out for command ${command.commandId}`,
        'PLC_REQUEST_TIMEOUT',
        command.type === 'READ' ? 'FAILED' : 'UNKNOWN'
      );
      error.transportAborted = true;
      error.reconnectRequested = true;
      try {
        this.plcManager.requestReconnect?.(
          command.floor,
          error,
          command.connectionGeneration
        );
      } catch (reconnectError) {
        this.logger.error(
          `Floor ${command.floor}: failed to request reconnect after timeout: ${reconnectError.message}`
        );
      }
      await requestPromise.catch(() => {});
      throw error;
    }

    clearTimeout(timer);
    if (outcome.error) throw outcome.error;
    return outcome.value;
  }

  async _execute(command) {
    if (command.type === 'READ') return this._executeRead(command);
    if (command.type === 'WRITE') return this._executeWrite(command);
    if (command.type === 'TRANSACTION') return this._executeTransaction(command);
    throw new Error(`Unknown command type: ${command.type}`);
  }

  async _executeTransaction({ floor, operations, connectionGeneration, commandId }) {
    const results = [];
    let observedRegisters = null;
    let observedAt = null;
    let writeAcknowledged = false;
    let verifying = false;
    try {
      for (const operation of operations) {
        if (operation.type !== 'WRITE_COIL') {
          throw new Error(`Unknown transaction operation: ${operation.type}`);
        }
        await this._awaitModbusRequest(
          this.plcManager.writeCoil(
            floor,
            operation.address,
            operation.value,
            connectionGeneration
          ),
          { floor, commandId, connectionGeneration, type: 'TRANSACTION' },
          this.executionTimeoutMs,
          'execution'
        );
        writeAcknowledged = true;
        verifying = true;
        this.logger.debug(
          `Transaction ${commandId}: WRITE coil ${operation.address}=${operation.value} on floor ${floor}`
        );
        if (operation.verify) {
          const { startAddress, count, registerIndex, bitIndex, expected } = operation.verify;
          const registers = await this._awaitModbusRequest(
            this.plcManager.readRegisters(
              floor,
              startAddress,
              count,
              connectionGeneration
            ),
            { floor, commandId, connectionGeneration, type: 'TRANSACTION' },
            this.verificationTimeoutMs,
            'verification'
          );
          if (
            !Array.isArray(registers) ||
            registers.length < count ||
            !Number.isInteger(registers[registerIndex])
          ) {
            throw this._createError(
              `PLC returned an incomplete relay verification snapshot for floor ${floor}`,
              'PLC_VERIFY_FAILED',
              'VERIFY_FAILED'
            );
          }
          observedRegisters = registers;
          observedAt = new Date().toISOString();
          const actual = !!((observedRegisters[registerIndex] >> bitIndex) & 1);
          if (actual !== expected) {
            throw this._createError(
              `PLC output verification failed at register ${startAddress + registerIndex}, bit ${bitIndex}`,
              'PLC_VERIFY_FAILED',
              'VERIFY_FAILED'
            );
          }
        }
        verifying = false;
        writeAcknowledged = false;
        results.push({ address: operation.address, value: operation.value });
      }
    } catch (error) {
      if (error.code !== 'PLC_VERIFY_FAILED') {
        const reconnectRequested = error.reconnectRequested;
        if (this._isConnectionError(error) || error.transportAborted) {
          error = this._createError(
            `Relay transaction ${commandId} outcome is unknown: ${error.message}`,
            'PLC_COMMAND_UNKNOWN',
            'UNKNOWN'
          );
        } else if (verifying && writeAcknowledged) {
          error = this._createError(
            `Relay transaction ${commandId} could not verify the written output: ${error.message}`,
            'PLC_VERIFY_FAILED',
            'VERIFY_FAILED'
          );
        }
        error.reconnectRequested = reconnectRequested;
      }
      throw error;
    } finally {
      if (observedRegisters) {
        this._applySnapshotFromRegisters(
          floor,
          observedRegisters,
          observedAt,
          connectionGeneration
        );
      }
    }
    this.logger.info(`Transaction ${commandId} verified on floor ${floor}`);
    return results;
  }

  async _executeRead(command) {
    const {
      floor,
      registerType,
      startAddress,
      count,
      connectionGeneration = 0
    } = command;
    let result;
    if (registerType === 'holding') {
      result = await this._awaitModbusRequest(
        this.plcManager.readRegisters(
          floor,
          startAddress,
          count,
          connectionGeneration
        ),
        command,
        this.executionTimeoutMs,
        'execution'
      );
    } else {
      result = await this._awaitModbusRequest(
        this.plcManager.readCoils(
          floor,
          startAddress,
          count,
          connectionGeneration
        ),
        command,
        this.executionTimeoutMs,
        'execution'
      );
    }

    if (registerType === 'holding' && result) {
      this._applySnapshotFromRegisters(
        floor,
        result,
        new Date().toISOString(),
        connectionGeneration
      );
      this.logger.debug(`READ floor ${floor}: registers=${result.join(',')}`);
    }

    return result;
  }

  _applySnapshotFromRegisters(floor, registers, observedAt, generation) {
    const connection = this.plcManager.getConnectionStatus?.(floor);
    if (!connection?.connected || connection.generation !== generation) return null;

    const snapshot = {
      floor,
      registers,
      rooms: this.config.getRoomsByFloor(floor),
      observedAt,
      generation
    };
    const result = this.stateManager.applyPlcSnapshot(snapshot);
    if (result?.stale) return null;
    if (this.snapshotHandler) {
      try {
        this.snapshotHandler(snapshot);
      } catch (error) {
        this.logger.error(`Floor ${floor}: failed to publish snapshot: ${error.message}`);
      }
    }
    return snapshot;
  }

  async _executeWrite(command) {
    const { floor, commandType, address, value, connectionGeneration } = command;
    try {
      let result;
      if (commandType === 'writeCoil') {
        result = await this._awaitModbusRequest(
          this.plcManager.writeCoil(floor, address, value, connectionGeneration),
          command,
          this.executionTimeoutMs,
          'execution'
        );
      } else if (commandType === 'writeRegister') {
        result = await this._awaitModbusRequest(
          this.plcManager.writeRegister(floor, address, value, connectionGeneration),
          command,
          this.executionTimeoutMs,
          'execution'
        );
      } else {
        throw new Error(`Unknown write type: ${commandType}`);
      }

      this.logger.info(`WRITE floor ${floor}: ${commandType}(${address})=${value}`);
      return result;
    } catch (error) {
      this.logger.error(`WRITE failed for floor ${floor}: ${error.message}`);
      throw error;
    }
  }

  // ─── Polling ───────────────────────────────────────────────────────────────

  startReadPolling(floor, startAddress = 100, count = 2) {
    this.pollingService.startFloor(floor, startAddress, count);
  }

  stopReadPolling(floor) {
    this.pollingService.stopFloor(floor);
  }

  clearQueuedReads(floor) {
    const queue = this.queues.get(`floor_${floor}`);
    if (!queue) return;
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].type === 'READ') {
        const [command] = queue.splice(index, 1);
        if (command.callback || command.callbacks?.length) {
          this._notifyCommand(command, this._createError(
            `Floor ${floor} queued READ was cancelled`,
            'COMMAND_CANCELLED',
            'FAILED'
          ));
        }
      }
    }
  }

  prepareFloorForRelayRestore(floor) {
    const key = `floor_${floor}`;
    const wasPolling = this.pollingService.timers.has(`floor_${floor}`);
    this.stopReadPolling(floor);
    this.clearQueuedReads(floor);
    this.isPaused.set(key, false);
    return wasPolling;
  }

  isFloorConnected(floor) {
    return this.plcManager.getConnectionStatus(floor).connected;
  }

  resumeFloorPollingAfterRelayRestore(floor, wasPolling) {
    if (wasPolling) this.refreshFloorPolling(floor);
  }

  refreshFloorPolling(floor) {
    this.pollingService.refreshFloor(floor);
  }

  updatePollingInterval(interval) {
    this.pollingService.updateInterval(interval);
  }

  startAllPolling() {
    this.pollingService.startAll();
  }

  stopAllPolling() {
    this.pollingService.stopAll();
  }

  // ─── Status & Cleanup ──────────────────────────────────────────────────────

  getQueueStatus() {
    return Object.fromEntries(
      [...this.queues.entries()].map(([key, queue]) => {
        const floor = parseInt(key.split('_')[1]);
        const connection = this.plcManager.getConnectionStatus(floor);
        const lastSuccessfulReadAt = this.stateManager.lastSuccessfulReadAt?.get(floor) || null;
        const snapshotAgeMs = lastSuccessfulReadAt
          ? Math.max(0, Date.now() - Date.parse(lastSuccessfulReadAt))
          : null;
        const staleAfterMs = this.config.app?.snapshot_stale_after_ms ?? 5000;
        return [key, {
          floor,
          queueLength: queue.length,
          pendingCommands: queue.length,
          activeCommand: this.activeCommands.get(key) || null,
          queueCapacity: this.maxQueueLength,
          isPaused: this.isPaused.get(key),
          isProcessing: this.isProcessing.get(key),
          skippedPollTicks: this.pollingService.skippedTicks.get(key) || 0,
          commandRejectedTotal: this.rejectedCommandCount,
          commandUnknownTotal: this.unknownCommandCount,
          commandVerifyFailedTotal: this.verifyFailedCommandCount,
          tcpConnected: connection.connected,
          connectionGeneration: connection.generation ?? null,
          lifecycleState: connection.lifecycleState,
          isReconnecting: connection.isReconnecting,
          lastError: connection.lastError,
          snapshotAgeMs,
          snapshotStale: snapshotAgeMs === null || snapshotAgeMs > staleAfterMs,
          commands: queue.map(c => `${c.type}(${c.address ?? ''})`).join(', ') || 'empty'
        }];
      })
    );
  }

  destroy() {
    this.pollingService.destroy();
    for (const [key, queue] of this.queues) {
      this._failQueuedCommands(queue, this._createError(
        `Floor ${key.slice('floor_'.length)} command queue was stopped`,
        'COMMAND_QUEUE_STOPPED',
        'FAILED'
      ));
    }
    this.queues.clear();
    this.isProcessing.clear();
    this.isPaused.clear();
    this.activeReads.clear();
    this.logger.info('CommandQueue destroyed - all timers and queues cleared');
  }
}

export default new CommandQueue({ plcManager, stateManager, config, logger });
