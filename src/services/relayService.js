import commandQueue from './commandQueue.js';
import monitorService from './monitorService.js';
import stateManager from './stateManager.js';
import config from '../utils/configLoader.js';
import logger from '../utils/logger.js';

export class RelayAuthorizationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RelayAuthorizationError';
    this.status = 403;
  }
}

export class RelayService {
  constructor({ commandQueue, stateManager, monitorService, config, logger }) {
    this.commandQueue = commandQueue;
    this.stateManager = stateManager;
    this.monitorService = monitorService;
    this.config = config;
    this.logger = logger;
  }

  async setRelay(room, relayType, setValue, userRole, { skipInterlock = false } = {}) {
    this._assertRelayControlAllowed(room, relayType, userRole);
    const mapping = this.config.getRoomMapping(room);
    if (!mapping) {
      throw new Error(`Room ${room} not in mapping`);
    }

    const coilAddress = relayType === 'main' ? mapping.y_main_coil : mapping.y_sub_coil;
    const value = setValue.toLowerCase() === 'on';

    return new Promise((resolve, reject) => {
      const writeCallback = (error) => this._handleWriteResult({
        error,
        room,
        relayType,
        setValue,
        value,
        mapping,
        skipInterlock,
        resolve,
        reject
      });

      this.commandQueue.enqueueWriteCoil(
        mapping.floor,
        coilAddress,
        value,
        writeCallback
      );
    });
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
        savedState: this.stateManager.getCoilState(room)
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
      throw new Error('Write relay functionality is disabled');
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

  _handleWriteResult({
    error,
    room,
    relayType,
    setValue,
    value,
    mapping,
    skipInterlock,
    resolve,
    reject
  }) {
    if (error) {
      this.logger.error(`Relay write failed for room ${room} ${relayType}: ${error.message}`);
      reject(error);
      return;
    }

    try {
      const changed = this.stateManager.updateCoilState(room, relayType, value);
      if (changed) {
        this.logger.info(`Relay ${relayType} set to ${setValue} for room ${room}`);
        this.monitorService.emitStateUpdate();
      }

      if (!skipInterlock) this._queueInterlockIfRequired(room, relayType, value, mapping);
      resolve(this._createRelayResult(room, relayType, value, mapping.floor));
    } catch (processingError) {
      this.logger.error(`Error processing relay write for room ${room}: ${processingError.message}`);
      reject(processingError);
    }
  }

  _queueInterlockIfRequired(room, relayType, value, mapping) {
    if (relayType !== 'main' || value || !this.config.app.interlock_enabled) return;

    this.logger.debug(`Interlock: queuing sub relay OFF for room ${room}`);
    this.commandQueue.enqueueWriteCoil(mapping.floor, mapping.y_sub_coil, false);
  }

  _createRelayResult(room, relayType, value, floor) {
    return {
      room,
      status: value ? 'on' : 'off',
      type: relayType,
      floor,
      timestamp: new Date().toISOString()
    };
  }
}

export default new RelayService({
  commandQueue,
  stateManager,
  monitorService,
  config,
  logger
});
