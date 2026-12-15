import { ValidationError } from '../../errors/AppError.js';

export class MonitorUseCases {
  constructor({ stateManager, plcManager, historyLogger, config, monitorService }) {
    Object.assign(this, { stateManager, plcManager, historyLogger, config, monitorService });
  }

  getRoomStates() {
    let roomStates = this.stateManager.getAllRoomStates();
    let coilStates = this.stateManager.getAllCoilStates();
    if (Object.keys(roomStates).length === 0) {
      this.config.roomMap.forEach((mapping, roomId) => {
        if (!roomStates[roomId]) roomStates[roomId] = {
          room: roomId, state: 0, stateName: 'Trống', x_input: false,
          y_output_main: false, y_output_sub: false, timestamp: new Date().toISOString()
        };
        if (!coilStates[roomId]) coilStates[roomId] = {
          y_output_main: false, y_output_sub: false, timestamp: new Date().toISOString()
        };
      });
    }
    return [...this.config.roomMap.entries()].map(([roomId, mapping]) => {
      const roomState = roomStates[roomId] || {
        state: 0, stateName: 'Trống', x_input: false, timestamp: new Date().toISOString()
      };
      const coilState = coilStates[roomId] || {};
      return {
        room: parseInt(roomId) || roomId, floor: mapping.floor, show_in_ui: mapping.show_in_ui,
        mainStatus: coilState.y_output_main || false, subStatus: coilState.y_output_sub || false,
        state: roomState.state, stateName: roomState.stateName || 'Không xác định',
        x_input: roomState.x_input, timestamp: roomState.timestamp
      };
    });
  }

  getPlcStatus() { return this.plcManager.getAllConnectionStatus(); }
  getStateHistory(filters) { return this.historyLogger.getHistory(filters); }

  updateRoomFromApi({ room, d100, d101, xInput, yMain, ySub }) {
    if (!room) throw new ValidationError('Missing room in request body', { code: 'ROOM_REQUIRED' });
    const roomId = room.toString();
    const mapping = this.config.getRoomMapping(roomId);
    if (!mapping) throw new ValidationError(`Room ${roomId} not found in mapping`, { code: 'ROOM_MAPPING_NOT_FOUND' });
    let registers;
    if (typeof d100 !== 'undefined' && typeof d101 !== 'undefined') {
      registers = [Number(d100), Number(d101)];
    } else {
      const x = xInput ? 1 : 0, ym = yMain ? 1 : 0, ys = ySub ? 1 : 0;
      registers = [x << mapping.x_input, (ym << mapping.y_output_main) | (ys << mapping.y_output_sub)];
    }
    const observedAt = new Date().toISOString();
    const generation = this.plcManager.getConnectionStatus(mapping.floor).generation ?? 0;
    this.stateManager.applyPlcSnapshot({
      floor: mapping.floor, registers, rooms: [{ room: roomId, mapping }],
      observedAt, generation, source: 'api'
    });
    this.monitorService.emitStateUpdate(mapping.floor, observedAt);
    return {
      success: true, room: roomId,
      state: this.stateManager.getRoomState(roomId) || {},
      coil: this.stateManager.getCoilState(roomId) || {},
      timestamp: new Date().toISOString()
    };
  }
}
