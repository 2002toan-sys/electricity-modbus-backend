import { AppError, ForbiddenError, ServiceUnavailableError } from '../errors/AppError.js';

export class RelayAuthorizationError extends AppError {
  constructor(message) {
    super(message, { status: 403, code: 'RELAY_FORBIDDEN' });
    this.name = 'RelayAuthorizationError';
  }
}

export class RelayService {
  constructor({ commandQueue, stateManager, config, logger }) {
    this.commandQueue = commandQueue;
    this.stateManager = stateManager;
    this.config = config;
    this.logger = logger;
  }

  getMainRelayStatuses(rooms = []) {
    const allRoomStates = this.stateManager.getAllRoomStates();
    const roomIds = rooms.length === 0 ? Object.keys(allRoomStates) : rooms;
    return Object.fromEntries(
      roomIds.map((room) => [room, allRoomStates[room]?.y_output_main ? 'on' : 'off'])
    );
  }

  async setRelay(room, relayType, setValue, userRole, { skipInterlock = false } = {}) {
    this._assertRelayControlAllowed(room, relayType, userRole);
    const mapping = this.config.getRoomMapping(room);
    if (!mapping) {
      throw new AppError(`Room ${room} not in mapping`, { code: 'ROOM_MAPPING_NOT_FOUND' });
    }

    const value = setValue.toLowerCase() === 'on';
    const operations = [this._createRelayOperation(room, relayType, value, mapping)];
    if (
      !skipInterlock &&
      relayType === 'main' &&
      !value &&
      this.config.app.interlock_enabled
    ) {
      operations.push(this._createRelayOperation(room, 'sub', false, mapping));
    }

    return new Promise((resolve, reject) => {
      const transactionCallback = (error, result) => this._handleTransactionResult({
        error,
        result,
        room,
        relayType,
        setValue,
        value,
        operations,
        floor: mapping.floor,
        resolve,
        reject
      });

      this.commandQueue.enqueueTransaction(
        mapping.floor,
        operations,
        transactionCallback,
        { source: skipInterlock ? 'restore' : 'api' }
      );
    });
  }

  _createRelayOperation(room, relayType, value, mapping) {
    const address = relayType === 'main' ? mapping.y_main_coil : mapping.y_sub_coil;
    const bitIndex = relayType === 'main'
      ? mapping.y_output_main
      : mapping.y_output_sub;
    const plcConfig = this.config.getPLCConfig?.(mapping.floor);
    const dataRegisters = plcConfig?.dataRegisters || { startAddress: 100, count: 2 };
    const outputRegisterOffset = 1;
    if (dataRegisters.count <= outputRegisterOffset) {
      throw new AppError(`PLC floor ${mapping.floor} configuration does not include output register`, { code: 'PLC_OUTPUT_REGISTER_MISSING' });
    }
    if (!Number.isInteger(bitIndex) || bitIndex < 0 || bitIndex > 15) {
      throw new AppError(`Room ${room} has an invalid ${relayType} output bit mapping`, { code: 'PLC_OUTPUT_BIT_INVALID' });
    }

    return {
      type: 'WRITE_COIL',
      room,
      relayType,
      address,
      value,
      verify: {
        startAddress: dataRegisters.startAddress,
        count: dataRegisters.count,
        registerIndex: outputRegisterOffset,
        bitIndex,
        expected: value
      }
    };
  }

  async restoreSavedRelayStates({ floor } = {}) {
    const result = { restored: [], skipped: [], errors: [] };

    const floors = floor === undefined
      ? this.config.plcs.map((plc) => plc.floor)
      : [floor];
    for (const relayFloor of floors) {
      const floorRooms = this.config.getRoomsByFloor(relayFloor);
      if (this.commandQueue.isFloorConnected &&
          !this.commandQueue.isFloorConnected(relayFloor)) {
        for (const { room } of floorRooms) {
          result.skipped.push({ room, reason: `PLC floor ${relayFloor} is disconnected` });
        }
        this.logger.warn(`Skipped relay restore for disconnected PLC floor ${relayFloor}`);
        continue;
      }

      const savedRooms = floorRooms.map(({ room }) => ({
        room,
        savedState: this.stateManager.getDesiredRelayState(room)
      }));
      const wasPolling = this.commandQueue.prepareFloorForRelayRestore
        ? this.commandQueue.prepareFloorForRelayRestore(relayFloor)
        : false;

      try {
        for (const { room, savedState } of savedRooms) {
          if (!savedState) {
            result.skipped.push({ room, reason: 'Saved relay state is unavailable' });
            this.logger.warn(`Skipped relay restore for room ${room}: saved state is unavailable`);
            continue;
          }

          for (const [relayType, value] of [
            ['main', savedState.y_output_main],
            ['sub', savedState.y_output_sub]
          ]) {
            try {
              await this.setRelay(room, relayType, value ? 'on' : 'off', 'admin', {
                skipInterlock: true
              });
              result.restored.push({ room, type: relayType, status: value ? 'on' : 'off' });
            } catch (error) {
              result.errors.push({ room, type: relayType, error: error.message });
              this.logger.error(
                `Failed to restore ${relayType} relay for room ${room}: ${error.message}`
              );
            }
          }
        }
      } finally {
        this.commandQueue.resumeFloorPollingAfterRelayRestore?.(relayFloor, wasPolling);
      }
    }

    return result;
  }

  _assertRelayControlAllowed(room, relayType, userRole) {
    if (!this.config.app?.write_relay_enabled) {
      throw new ServiceUnavailableError('Write relay functionality is disabled', { code: 'RELAY_WRITE_DISABLED' });
    }

    if (userRole === 'admin') return;
    if (userRole !== 'user') {
      throw new RelayAuthorizationError('Authenticated role cannot control relays');
    }

    if (relayType === 'main') {
      throw new RelayAuthorizationError('User role cannot control main relay');
    }

    if (relayType === 'sub') {
      const roomState = this.stateManager.getRoomState(room);
      if (!roomState || !roomState.y_output_main) {
        throw new RelayAuthorizationError('User can only control sub relay when main relay is ON');
      }
    }
  }

  _handleTransactionResult({
    error,
    result,
    room,
    relayType,
    setValue,
    value,
    operations,
    floor,
    resolve,
    reject
  }) {
    if (error) {
      this.logger.error(`Relay write failed for room ${room} ${relayType}: ${error.message}`);
      reject(error);
      return;
    }

    try {
      if (result?.status !== 'VERIFIED') {
        throw Object.assign(new Error('PLC relay transaction was not verified'), {
          code: 'PLC_VERIFY_FAILED',
          outcome: 'VERIFY_FAILED'
        });
      }

      this.stateManager.updateDesiredRelayStates(operations.map((operation) => ({
        room: operation.room,
        relayType: operation.relayType,
        value: operation.value
      })));
      this.logger.info(`Relay ${relayType} set to ${setValue} for room ${room}`);

      resolve(this._createRelayResult(
        room,
        relayType,
        value,
        floor,
        result.commandId
      ));
    } catch (processingError) {
      this.logger.error(`Error processing relay write for room ${room}: ${processingError.message}`);
      reject(processingError);
    }
  }

  _createRelayResult(room, relayType, value, floor, commandId) {
    return {
      room,
      status: value ? 'on' : 'off',
      type: relayType,
      floor,
      verificationStatus: 'VERIFIED',
      commandId,
      timestamp: new Date().toISOString()
    };
  }
}

