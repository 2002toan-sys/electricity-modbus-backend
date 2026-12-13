import commandQueue from './commandQueue.js';
import stateManager from './stateManager.js';
import config from '../utils/configLoader.js';
import logger from '../utils/logger.js';

/**
 * MonitorService: Handles broadcasting states via WebSocket
 * - CommandQueue handles polling (read every 500ms)
 * - MonitorService handles broadcasting to clients
 * - Decoupled: clean separation of concerns
 */
export class MonitorService {
  constructor({
    commandQueue: queue = commandQueue,
    stateManager: states = stateManager,
    config: settings = config,
    logger: serviceLogger = logger,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval
  } = {}) {
    this.commandQueue = queue;
    this.stateManager = states;
    this.config = settings;
    this.logger = serviceLogger;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.io = null;
    this.broadcastInterval = null;
    this.lastStatusPayload = null;
  }

  /**
   * Set Socket.IO instance for broadcasting
   */
  setSocketIO(io) {
    this.io = io;
  }

  /**
   * Start monitoring and broadcasting
   */
  startMonitoring() {
    this.logger.info('MonitorService: starting...');

    this.commandQueue.startAllPolling();

    if (!this.broadcastInterval) {
      this.broadcastInterval = this.setIntervalFn(() => {
        this.emitConnectionStatus();
      }, 100);
    }

    this.logger.info('MonitorService: started (snapshot broadcasts follow successful polls)');
  }

  /**
   * Stop monitoring
   */
  stopMonitoring() {
    this.logger.info('MonitorService: stopping...');

    this.commandQueue.stopAllPolling();

    if (this.broadcastInterval) {
      this.clearIntervalFn(this.broadcastInterval);
      this.broadcastInterval = null;
    }

    this.logger.info('MonitorService: stopped');
  }

  _snapshotPayload(floor, observedAt) {
    let roomStates = this.stateManager.getAllRoomStates();
    let coilStates = this.stateManager.getAllCoilStates();
    if (floor !== undefined) {
      const roomIds = this.config.getRoomsByFloor(floor).map(({ room }) => room.toString());
      roomStates = Object.fromEntries(
        roomIds.filter((room) => roomStates[room]).map((room) => [room, roomStates[room]])
      );
      coilStates = Object.fromEntries(
        roomIds.filter((room) => coilStates[room]).map((room) => [room, coilStates[room]])
      );
    }

    return {
      roomStates,
      coilStates,
      queueStatus: this.commandQueue.getQueueStatus(),
      timestamp: observedAt || this._latestSnapshotTime() || new Date().toISOString()
    };
  }

  _latestSnapshotTime() {
    const readTimes = this.stateManager.lastSuccessfulReadAt
      ? [...this.stateManager.lastSuccessfulReadAt.values()]
      : [];
    if (readTimes.length > 0) {
      return readTimes.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    }
    const roomTimes = Object.values(this.stateManager.getAllRoomStates())
      .map((room) => room.timestamp)
      .filter(Boolean);
    return roomTimes.sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
  }

  emitInitialState(socket) {
    socket.emit('roomStateUpdate', this._snapshotPayload());
  }

  emitStateUpdate(floor, observedAt) {
    if (!this.io) return false;
    this.io.emit('roomStateUpdate', this._snapshotPayload(floor, observedAt));
    return true;
  }

  /**
   * Broadcast PLC connection status only on change
   */
  emitConnectionStatus() {
    if (!this.io) return;

    const statuses = this.commandQueue.getQueueStatus();
    const statusPayload = JSON.stringify(Object.fromEntries(
      Object.entries(statuses).map(([floor, status]) => {
        const stableStatus = { ...status };
        delete stableStatus.snapshotAgeMs;
        return [floor, stableStatus];
      })
    ));

    if (this.lastStatusPayload !== statusPayload) {
      this.io.emit('plcStatus', {
        statuses,
        timestamp: new Date().toISOString()
      });
      this.lastStatusPayload = statusPayload;
    }
  }

  /**
   * Cleanup
   */
  destroy() {
    this.stopMonitoring();
    this.logger.info('MonitorService: destroyed');
  }
}

export default new MonitorService();