import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';

export class RoomConfigurationUseCases {
  constructor({ configService, config, stateManager }) {
    Object.assign(this, { configService, config, stateManager });
  }
  list() { return this.configService.listRooms(); }
  create(room) {
    if (room.is_active && !this.configService.hasActivePlc(room.floor)) {
      throw new ValidationError(`No active PLC configured for floor ${room.floor}`, {
        code: 'ACTIVE_PLC_REQUIRED'
      });
    }
    this.configService.createRoom(room);
    this.config.reload();
    this.stateManager.loadRoomState(room.room_number);
    return this.configService.getRoom(room.room_number);
  }
  update(room) {
    if (!this.configService.getRoom(room.room_number)) {
      throw new NotFoundError(`Room ${room.room_number} not found`, { code: 'ROOM_NOT_FOUND' });
    }
    if (room.is_active && !this.configService.hasActivePlc(room.floor)) {
      throw new ValidationError(`No active PLC configured for floor ${room.floor}`, {
        code: 'ACTIVE_PLC_REQUIRED'
      });
    }
    this.configService.updateRoom(room);
    this.config.reload();
    return this.configService.getRoom(room.room_number);
  }
  delete(roomNumber) {
    const changes = this.configService.deactivateRoom(roomNumber);
    if (!changes) throw new NotFoundError(`Room ${roomNumber} not found`, { code: 'ROOM_NOT_FOUND' });
    this.config.reload();
    return this.configService.getRoom(roomNumber);
  }
}
