import db from '../database/db.js';
import { ConfigRepository } from '../repositories/configRepository.js';

/**
 * Application service for system, PLC and room configuration.
 * Business workflows remain here; persistence is delegated to ConfigRepository.
 */
export class ConfigService {
  constructor({ repository }) {
    if (!repository) throw new TypeError('ConfigService requires a configuration repository');
    this.repository = repository;
  }

  getAllSystemConfigs() { return this.repository.getAllSystemConfigs(); }
  getSystemConfigValue(key) { return this.repository.getSystemConfigValue(key); }
  upsertSystemConfigs(entries) { return this.repository.upsertSystemConfigs(entries); }
  listPlcs() { return this.repository.listPlcs(); }
  getPlc(floor) { return this.repository.getPlc(floor); }
  hasPlc(floor) { return this.repository.hasPlc(floor); }
  createPlc(floor, plc) { return this.repository.createPlc(floor, plc); }
  updatePlc(floor, plc) { return this.repository.updatePlc(floor, plc); }
  countRoomsOnFloor(floor) { return this.repository.countRoomsOnFloor(floor); }
  deletePlc(floor) { return this.repository.deletePlc(floor); }
  listRooms() { return this.repository.listRooms(); }
  getRoom(roomNumber) { return this.repository.getRoom(roomNumber); }
  hasActivePlc(floor) { return this.repository.hasActivePlc(floor); }
  createRoom(room) { return this.repository.createRoom(room); }
  updateRoom(room) { return this.repository.updateRoom(room); }
  deactivateRoom(roomNumber) { return this.repository.deactivateRoom(roomNumber); }
}

export default new ConfigService({ repository: new ConfigRepository(db) });
