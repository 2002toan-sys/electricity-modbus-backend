import logger from '../utils/logger.js';
import historyLogger from './historyLogger.js';
import notificationService from './notificationService.js';
import db from '../database/db.js';
import config from '../utils/configLoader.js';

/**
 * StateManager keeps observed room/relay state separate from desired relay state.
 * - In-memory projections support fast reads.
 * - Dirty observed and desired projections retry SQLite persistence independently of PLC polling.
 */
export class StateManager {
  constructor({
    logger,
    historyLogger,
    notificationService,
    db,
    config,
    persistenceRetryMs = 5000,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
  }) {
    this.logger = logger;
    this.historyLogger = historyLogger;
    this.notificationService = notificationService;
    this.db = db;
    this.config = config;
    this.persistenceRetryMs = persistenceRetryMs;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    // Prepare SQLite statements
    this._initPreparedStatements();

    // Lookup map for O(1) calculateRoomState: "x-y-ySub" -> { state, stateName }
    this.stateLookup = this._initStateLookup();

    // In-memory room states and coil states loaded from SQLite
    this.roomStates = {};
    this.coilStates = {};
    this.desiredRelayStates = {};
    this.dirtyRooms = new Map();
    this.dirtyDesiredRelayStates = new Map();
    this.persistenceRetryTimer = null;
    this.latestSnapshotGeneration = new Map();
    this.lastSuccessfulReadAt = new Map();
    this._loadInitialStates();
  }

  _initPreparedStatements() {
    try {
      this.updateSnapshotStmt = this.db.prepare(`
        UPDATE room_current_states
        SET state = @state,
            state_name = @stateName,
            x_input = @xInput,
            y_output_main = @yOutputMain,
            y_output_sub = @yOutputSub,
            main_relay_status = @mainRelayStatus,
            sub_relay_status = @subRelayStatus,
            last_updated = @observedAt
        WHERE room_number = @room
      `);
      this.upsertDesiredRelayStateStmt = this.db.prepare(`
        INSERT INTO room_desired_states (
          room_number, main_relay_desired, sub_relay_desired, updated_at
        ) VALUES (
          @room, @mainRelayDesired, @subRelayDesired, @updatedAt
        )
        ON CONFLICT(room_number) DO UPDATE SET
          main_relay_desired = excluded.main_relay_desired,
          sub_relay_desired = excluded.sub_relay_desired,
          updated_at = excluded.updated_at
      `);

      this.loadAllStmt = this.db.prepare(`SELECT * FROM room_current_states`);
      this.loadAllDesiredRelayStatesStmt = this.db.prepare(
        'SELECT * FROM room_desired_states'
      );
      this.loadRoomStmt = this.db.prepare(`
        SELECT * FROM room_current_states WHERE room_number = ?
      `);
      this.loadDesiredRelayStateStmt = this.db.prepare(
        'SELECT * FROM room_desired_states WHERE room_number = ?'
      );
    } catch (err) {
      this.logger.error(`StateManager prepared statements error: ${err.message}`);
    }
  }

  _loadInitialStates() {
    try {
      const rows = this.loadAllStmt.all();
      for (const row of rows) {
        const room = row.room_number;
        this.roomStates[room] = {
          room,
          state: row.state,
          stateName: row.state_name || 'Trống',
          x_input: Boolean(row.x_input),
          y_output_main: Boolean(row.y_output_main),
          y_output_sub: Boolean(row.y_output_sub),
          timestamp: row.last_updated || new Date().toISOString()
        };

        this.coilStates[room] = {
          y_output_main: Boolean(row.main_relay_status),
          y_output_sub: Boolean(row.sub_relay_status),
          timestamp: row.last_updated || new Date().toISOString()
        };
      }
      for (const row of this.loadAllDesiredRelayStatesStmt.all()) {
        this.desiredRelayStates[row.room_number] = {
          y_output_main: Boolean(row.main_relay_desired),
          y_output_sub: Boolean(row.sub_relay_desired),
          timestamp: row.updated_at || new Date().toISOString()
        };
      }
      this.logger.info(`StateManager: Loaded ${rows.length} room states from SQLite`);
    } catch (error) {
      this.logger.error(`StateManager failed to load initial states from SQLite: ${error.message}`);
      throw error;
    }
  }

  loadRoomState(room) {
    const row = this.loadRoomStmt.get(room.toString());
    if (!row) {
      throw new Error(`Room state not found for room ${room}`);
    }
    this.roomStates[row.room_number] = {
      room: row.room_number,
      state: row.state,
      stateName: row.state_name || 'Trống',
      x_input: Boolean(row.x_input),
      y_output_main: Boolean(row.y_output_main),
      y_output_sub: Boolean(row.y_output_sub),
      timestamp: row.last_updated || new Date().toISOString()
    };
    this.coilStates[row.room_number] = {
      y_output_main: Boolean(row.main_relay_status),
      y_output_sub: Boolean(row.sub_relay_status),
      timestamp: row.last_updated || new Date().toISOString()
    };
    const desired = this.loadDesiredRelayStateStmt.get(row.room_number);
    if (desired) {
      this.desiredRelayStates[row.room_number] = {
        y_output_main: Boolean(desired.main_relay_desired),
        y_output_sub: Boolean(desired.sub_relay_desired),
        timestamp: desired.updated_at || new Date().toISOString()
      };
    }
  }

  _initStateLookup() {
    const lookup = {};
    const definitions = {
      0: { name: 'Trống', x: false, y: false, ySub: false },
      1: { name: 'Chờ khách', x: false, y: true, ySub: false },
      2: { name: 'Có khách', x: true, y: true, ySub: false },
      3: { name: 'Bật cưỡng bức', x: true, y: true, ySub: true },
      4: { name: 'Bảo trì', x: true, y: false, ySub: true }
    };

    for (const [id, s] of Object.entries(definitions)) {
      const key = `${!!s.x}-${!!s.y}-${!!s.ySub}`;
      lookup[key] = { state: parseInt(id), stateName: s.name };
    }
    return lookup;
  }

  calculateRoomState(x, y, ySub) {
    const key = `${!!x}-${!!y}-${!!ySub}`;
    return this.stateLookup[key] || { state: -1, stateName: 'Unknown' };
  }

  applyPlcSnapshot({
    floor,
    registers,
    rooms,
    observedAt = new Date().toISOString(),
    generation = 0,
    source = 'poll'
  }) {
    if (!Array.isArray(registers) || registers.length < 2) {
      throw new Error(`PLC floor ${floor} returned an incomplete register snapshot`);
    }
    if (!Array.isArray(rooms)) {
      throw new Error(`PLC floor ${floor} snapshot is missing room mappings`);
    }
    if (!Number.isFinite(Date.parse(observedAt))) {
      throw new Error(`PLC floor ${floor} snapshot has an invalid observation timestamp`);
    }

    const previousGeneration = this.latestSnapshotGeneration.get(floor);
    if (
      source === 'poll' &&
      previousGeneration !== undefined &&
      generation < previousGeneration
    ) {
      return { floor, generation, observedAt, stale: true, changedRooms: [] };
    }

    const [inputRegister, outputRegister] = registers;
    const changedRooms = [];
    for (const { room, mapping } of rooms) {
      const xInput = !!((inputRegister >> mapping.x_input) & 1);
      const yOutputMain = !!((outputRegister >> mapping.y_output_main) & 1);
      const yOutputSub = !!((outputRegister >> mapping.y_output_sub) & 1);
      const projection = this.applyObservedRoomState({
        room,
        floor,
        xInput,
        yOutputMain,
        yOutputSub,
        observedAt
      });
      if (projection) changedRooms.push(projection);
    }

    if (source === 'poll') {
      this.latestSnapshotGeneration.set(floor, generation);
      this.lastSuccessfulReadAt.set(floor, observedAt);
    }

    this.persistDirtyState();

    return { floor, generation, observedAt, stale: false, changedRooms };
  }

  applyObservedRoomState({
    room,
    floor,
    xInput,
    yOutputMain,
    yOutputSub,
    observedAt = new Date().toISOString()
  }) {
    const { state, stateName } = this.calculateRoomState(
      xInput,
      yOutputMain,
      yOutputSub
    );
    const previousRoomState = this.roomStates[room];
    const previousCoilState = this.coilStates[room];
    const changed = !previousRoomState ||
      previousRoomState.state !== state ||
      previousRoomState.x_input !== xInput ||
      previousRoomState.y_output_main !== yOutputMain ||
      previousRoomState.y_output_sub !== yOutputSub ||
      !previousCoilState ||
      previousCoilState.y_output_main !== yOutputMain ||
      previousCoilState.y_output_sub !== yOutputSub;

    this.roomStates[room] = {
      room,
      state,
      stateName,
      x_input: xInput,
      y_output_main: yOutputMain,
      y_output_sub: yOutputSub,
      timestamp: observedAt
    };
    this.coilStates[room] = { y_output_main: yOutputMain, y_output_sub: yOutputSub, timestamp: observedAt };

    if (!changed) return null;

    const projection = {
      room,
      state,
      stateName,
      xInput,
      yOutputMain,
      yOutputSub,
      previousStateName: previousRoomState?.stateName,
      floor,
      observedAt
    };
    this.dirtyRooms.set(room, projection);
    if (projection.previousStateName && projection.previousStateName !== stateName) {
      this.handleStateTransition(room, floor, projection.previousStateName, stateName);
    }
    return projection;
  }

  persistDirtyState() {
    if (this.dirtyRooms.size === 0 && this.dirtyDesiredRelayStates.size === 0) return true;
    const rooms = [...this.dirtyRooms.entries()];
    const desiredStates = [...this.dirtyDesiredRelayStates.entries()];
    const persist = () => {
      for (const [room, projection] of rooms) {
        this.updateSnapshotStmt.run({
          room: room.toString(),
          state: projection.state,
          stateName: projection.stateName,
          xInput: projection.xInput ? 1 : 0,
          yOutputMain: projection.yOutputMain ? 1 : 0,
          yOutputSub: projection.yOutputSub ? 1 : 0,
          mainRelayStatus: projection.yOutputMain ? 1 : 0,
          subRelayStatus: projection.yOutputSub ? 1 : 0,
          observedAt: projection.observedAt
        });
      }
      for (const [room, desired] of desiredStates) {
        this.upsertDesiredRelayStateStmt.run({
          room: room.toString(),
          mainRelayDesired: desired.y_output_main ? 1 : 0,
          subRelayDesired: desired.y_output_sub ? 1 : 0,
          updatedAt: desired.timestamp
        });
      }
    };

    try {
      if (typeof this.db.transaction === 'function') this.db.transaction(persist)();
      else persist();
      for (const [room, projection] of rooms) {
        if (this.dirtyRooms.get(room) === projection) this.dirtyRooms.delete(room);
      }
      for (const [room, desired] of desiredStates) {
        if (this.dirtyDesiredRelayStates.get(room) === desired) {
          this.dirtyDesiredRelayStates.delete(room);
        }
      }
      if (this.persistenceRetryTimer) this.clearTimeoutFn(this.persistenceRetryTimer);
      this.persistenceRetryTimer = null;
      return true;
    } catch (error) {
      this.logger.error(`Failed to persist dirty room state: ${error.message}`);
      this._schedulePersistenceRetry();
      return false;
    }
  }

  _schedulePersistenceRetry() {
    if (this.persistenceRetryTimer) return;
    this.persistenceRetryTimer = this.setTimeoutFn(() => {
      this.persistenceRetryTimer = null;
      this.persistDirtyState();
    }, this.persistenceRetryMs);
    this.persistenceRetryTimer.unref?.();
  }

  updateRoomState(room, d100, d101, mapping) {
    const xInput = !!((d100 >> mapping.x_input) & 1);
    const yOutputMain = !!((d101 >> mapping.y_output_main) & 1);
    const yOutputSub = !!((d101 >> mapping.y_output_sub) & 1);
    const projection = this.applyObservedRoomState({
      room,
      floor: mapping.floor,
      xInput,
      yOutputMain,
      yOutputSub
    });
    if (projection) this.persistDirtyState();
  }

  handleStateTransition(room, floor, previousStateName, newStateName) {
    try {
      const message = this.notificationService.generateMessage(room, previousStateName, newStateName);

      // Log to history
      this.historyLogger.logStateChange(room, floor, previousStateName, newStateName, message);

      // Send notifications (Telegram, Email, WebSocket)
      this.notificationService.sendNotification(room, previousStateName, newStateName, message);

      this.logger.info(`State transition: Room ${room} ${previousStateName} → ${newStateName}`);
    } catch (error) {
      this.logger.error(`Failed to handle state transition: ${error.message}`);
    }
  }

  getRoomState(room) {
    return this.roomStates[room] || null;
  }

  getAllRoomStates() {
    return this.roomStates;
  }

  updateCoilState(room, relayType, value) {
    if (relayType !== 'main' && relayType !== 'sub') {
      throw new Error(`Unknown relay type: ${relayType}`);
    }
    const observed = this.roomStates[room] || {};
    const coils = this.coilStates[room] || {};
    const projection = this.applyObservedRoomState({
      room,
      floor: this.config?.getRoomMapping?.(room)?.floor,
      xInput: observed.x_input ?? false,
      yOutputMain: relayType === 'main' ? !!value : (coils.y_output_main ?? false),
      yOutputSub: relayType === 'sub' ? !!value : (coils.y_output_sub ?? false)
    });
    if (projection) this.persistDirtyState();
    return Boolean(projection);
  }

  updateDesiredRelayStates(operations) {
    let changed = false;
    const timestamp = new Date().toISOString();
    for (const { room, relayType, value } of operations) {
      if (relayType !== 'main' && relayType !== 'sub') {
        throw new Error(`Unknown relay type: ${relayType}`);
      }
      const current = this.desiredRelayStates[room] || {
        y_output_main: false,
        y_output_sub: false,
        timestamp
      };
      const next = {
        ...current,
        [relayType === 'main' ? 'y_output_main' : 'y_output_sub']: !!value,
        timestamp
      };
      if (
        current.y_output_main !== next.y_output_main ||
        current.y_output_sub !== next.y_output_sub
      ) {
        this.desiredRelayStates[room] = next;
        this.dirtyDesiredRelayStates.set(room, next);
        changed = true;
      }
    }
    this.persistDirtyState();
    return changed;
  }

  getCoilState(room) {
    return this.coilStates[room] || null;
  }

  getDesiredRelayState(room) {
    return this.desiredRelayStates[room] || null;
  }

  getAllCoilStates() {
    return this.coilStates;
  }

  destroy() {
    if (this.persistenceRetryTimer) this.clearTimeoutFn(this.persistenceRetryTimer);
    this.persistenceRetryTimer = null;
  }
}

export default new StateManager({
  logger,
  historyLogger,
  notificationService,
  db,
  config
});
