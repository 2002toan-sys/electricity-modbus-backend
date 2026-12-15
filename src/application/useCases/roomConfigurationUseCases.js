export class RoomConfigurationUseCases {
  constructor({ configService, config, stateManager }) {
    Object.assign(this, { configService, config, stateManager });
  }
  list() { return this.configService.listRooms(); }
  create(room) {
    if (room.is_active && !this.configService.hasActivePlc(room.floor)) {
      throw Object.assign(new Error(`No active PLC configured for floor ${room.floor}`), { status: 400 });
    }
    this.configService.createRoom(room);
    this.config.reload();
    this.stateManager.loadRoomState(room.room_number);
    return this.configService.getRoom(room.room_number);
  }
  update(room) {
    if (!this.configService.getRoom(room.room_number)) {
      throw Object.assign(new Error(`Room ${room.room_number} not found`), { status: 404 });
    }
    if (room.is_active && !this.configService.hasActivePlc(room.floor)) {
      throw Object.assign(new Error(`No active PLC configured for floor ${room.floor}`), { status: 400 });
    }
    this.configService.updateRoom(room);
    this.config.reload();
    return this.configService.getRoom(room.room_number);
  }
  delete(roomNumber) {
    const changes = this.configService.deactivateRoom(roomNumber);
    if (!changes) throw Object.assign(new Error(`Room ${roomNumber} not found`), { status: 404 });
    this.config.reload();
    return this.configService.getRoom(roomNumber);
  }
}
