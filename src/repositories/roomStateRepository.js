/**
 * SQLite persistence adapter for room observations and desired relay states.
 * Keeps SQL and transaction details out of the application-level StateManager.
 */
export class RoomStateRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== 'function') {
      throw new TypeError('RoomStateRepository requires a SQLite-compatible database');
    }
    this.db = db;
    this.statements = {
      updateSnapshot: db.prepare(`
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
      `),
      upsertDesired: db.prepare(`
        INSERT INTO room_desired_states (
          room_number, main_relay_desired, sub_relay_desired, updated_at
        ) VALUES (@room, @mainRelayDesired, @subRelayDesired, @updatedAt)
        ON CONFLICT(room_number) DO UPDATE SET
          main_relay_desired = excluded.main_relay_desired,
          sub_relay_desired = excluded.sub_relay_desired,
          updated_at = excluded.updated_at
      `),
      loadAll: db.prepare('SELECT * FROM room_current_states'),
      loadAllDesired: db.prepare('SELECT * FROM room_desired_states'),
      loadRoom: db.prepare('SELECT * FROM room_current_states WHERE room_number = ?'),
      loadDesired: db.prepare('SELECT * FROM room_desired_states WHERE room_number = ?')
    };
  }

  findAllRoomStates() { return this.statements.loadAll.all(); }
  findAllDesiredRelayStates() { return this.statements.loadAllDesired.all(); }
  findRoomState(room) { return this.statements.loadRoom.get(String(room)); }
  findDesiredRelayState(room) { return this.statements.loadDesired.get(String(room)); }

  saveChanges({ rooms = [], desiredStates = [] }) {
    const persist = () => {
      for (const { room, projection } of rooms) {
        this.statements.updateSnapshot.run({
          room: String(room),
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
      for (const { room, desired } of desiredStates) {
        this.statements.upsertDesired.run({
          room: String(room),
          mainRelayDesired: desired.y_output_main ? 1 : 0,
          subRelayDesired: desired.y_output_sub ? 1 : 0,
          updatedAt: desired.timestamp
        });
      }
    };

    if (typeof this.db.transaction === 'function') this.db.transaction(persist)();
    else persist();
  }
}
