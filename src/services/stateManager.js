import logger from '../utils/logger.js';
import historyLogger from './historyLogger.js';
import notificationService from './notificationService.js';
import db from '../database/db.js';
import config from '../utils/configLoader.js';

/**
 * StateManager: Manages room states (input from PLC) and relay coil states (output to PLC)
 * - In-memory cache for ultra-fast O(1) reads
 * - Persisted to SQLite table `room_current_states`
 */
export class StateManager {
  constructor({ logger, historyLogger, notificationService, db, config }) {
    this.logger = logger;
    this.historyLogger = historyLogger;
    this.notificationService = notificationService;
    this.db = db;
    this.config = config;
    // Prepare SQLite statements
    this._initPreparedStatements();

    // Lookup map for O(1) calculateRoomState: "x-y-ySub" -> { state, stateName }
    this.stateLookup = this._initStateLookup();

    // In-memory room states and coil states loaded from SQLite
    this.roomStates = {};
    this.coilStates = {};
    this.latestSnapshotGeneration = new Map();
    this.lastSuccessfulReadAt = new Map();
    this._loadInitialStates();
  }

  _initPreparedStatements() {
    try {
      this.updateRoomStateStmt = this.db.prepare(`
        UPDATE room_current_states
        SET state = @state,
            state_name = @stateName,
            x_input = @xInput,
            y_output_main = @yOutputMain,
            y_output_sub = @yOutputSub,
            last_updated = datetime('now')
        WHERE room_number = @room
      `);

      this.updateMainCoilStmt = this.db.prepare(`
        UPDATE room_current_states
        SET main_relay_status = ?, last_updated = datetime('now')
        WHERE room_number = ?
      `);

      this.updateSubCoilStmt = this.db.prepare(`
        UPDATE room_current_states
        SET sub_relay_status = ?, last_updated = datetime('now')
        WHERE room_number = ?
      `);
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

      this.loadAllStmt = this.db.prepare(`SELECT * FROM room_current_states`);
      this.loadRoomStmt = this.db.prepare(`
        SELECT * FROM room_current_states WHERE room_number = ?
      `);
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
      this.coilStates[room] = {
        y_output_main: yOutputMain,
        y_output_sub: yOutputSub,
        timestamp: observedAt
      };

      if (changed) {
        changedRooms.push({
          room,
          state,
          stateName,
          xInput,
          yOutputMain,
          yOutputSub,
          previousStateName: previousRoomState?.stateName,
          floor,
          observedAt
        });
      }
    }

    if (source === 'poll') {
      this.latestSnapshotGeneration.set(floor, generation);
      this.lastSuccessfulReadAt.set(floor, observedAt);
    }

    try {
      const persistChanges = () => {
        for (const room of changedRooms) {
          this.updateSnapshotStmt.run({
            room: room.room.toString(),
            state: room.state,
            stateName: room.stateName,
            xInput: room.xInput ? 1 : 0,
            yOutputMain: room.yOutputMain ? 1 : 0,
            yOutputSub: room.yOutputSub ? 1 : 0,
            mainRelayStatus: room.yOutputMain ? 1 : 0,
            subRelayStatus: room.yOutputSub ? 1 : 0,
            observedAt: room.observedAt
          });
        }
      };
      if (changedRooms.length > 0) {
        if (typeof this.db.transaction === 'function') this.db.transaction(persistChanges)();
        else persistChanges();
      }
    } catch (error) {
      this.logger.error(
        `Failed to persist PLC snapshot for floor ${floor}: ${error.message}`
      );
    }

    for (const room of changedRooms) {
      if (room.previousStateName && room.previousStateName !== room.stateName) {
        this.handleStateTransition(
          room.room,
          floor,
          room.previousStateName,
          room.stateName
        );
      }
    }

    return { floor, generation, observedAt, stale: false, changedRooms };
  }

  updateRoomState(room, d100, d101, mapping) {
    const xInput = !!((d100 >> mapping.x_input) & 1);
    const yOutputMain = !!((d101 >> mapping.y_output_main) & 1);
    const yOutputSub = !!((d101 >> mapping.y_output_sub) & 1);

    const previous = this.roomStates[room];
    const { state, stateName } = this.calculateRoomState(xInput, yOutputMain, yOutputSub);

    // Keep in-memory state current
    this.roomStates[room] = {
      room,
      state,
      stateName,
      x_input: xInput,
      y_output_main: yOutputMain,
      y_output_sub: yOutputSub,
      timestamp: new Date().toISOString()
    };

    // Change detection: only log/notify/write-db when changed
    const hasChanged = !previous ||
      previous.state !== state ||
      previous.x_input !== xInput ||
      previous.y_output_main !== yOutputMain ||
      previous.y_output_sub !== yOutputSub;

    if (hasChanged) {
      // Persist to SQLite
      try {
        this.updateRoomStateStmt.run({
          room: room.toString(),
          state,
          stateName,
          xInput: xInput ? 1 : 0,
          yOutputMain: yOutputMain ? 1 : 0,
          yOutputSub: yOutputSub ? 1 : 0
        });
      } catch (err) {
        this.logger.error(`Failed to update room state in SQLite for room ${room}: ${err.message}`);
      }

      if (previous && previous.stateName !== stateName) {
        this.handleStateTransition(room, mapping.floor, previous.stateName, stateName);
      }
    }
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
    const boolValue = !!value;
    const current = this.coilStates[room] || { y_output_main: null, y_output_sub: null };

    const isMainChange = relayType === 'main' && current.y_output_main !== boolValue;
    const isSubChange = relayType === 'sub' && current.y_output_sub !== boolValue;

    if (isMainChange || isSubChange || !this.coilStates[room]) {
      if (!this.coilStates[room]) {
        this.coilStates[room] = { y_output_main: null, y_output_sub: null };
      }

      if (relayType === 'main') {
        this.coilStates[room].y_output_main = boolValue;
        try {
          this.updateMainCoilStmt.run(boolValue ? 1 : 0, room.toString());
        } catch (err) {
          this.logger.error(`Failed to update main coil in SQLite for room ${room}: ${err.message}`);
        }
      } else {
        this.coilStates[room].y_output_sub = boolValue;
        try {
          this.updateSubCoilStmt.run(boolValue ? 1 : 0, room.toString());
        } catch (err) {
          this.logger.error(`Failed to update sub coil in SQLite for room ${room}: ${err.message}`);
        }
      }

      this.coilStates[room].timestamp = new Date().toISOString();
      return true;
    }

    return false;
  }

  getCoilState(room) {
    return this.coilStates[room] || null;
  }

  getAllCoilStates() {
    return this.coilStates;
  }
}

export default new StateManager({
  logger,
  historyLogger,
  notificationService,
  db,
  config
});
