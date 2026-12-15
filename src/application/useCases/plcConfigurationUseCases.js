import { ConflictError, NotFoundError } from '../../errors/AppError.js';

export class PlcConfigurationUseCases {
  constructor({ configService, config, plcManager }) {
    Object.assign(this, { configService, config, plcManager });
  }
  list() {
    return this.configService.listPlcs().map(plc => ({
      ...plc, ...this.plcManager.getConnectionStatus(plc.floor)
    }));
  }
  async create(floor, plcConfig) {
    if (this.configService.hasPlc(floor)) {
      throw new ConflictError(`PLC for floor ${floor} already exists`, { code: 'PLC_ALREADY_EXISTS' });
    }
    this.configService.createPlc(floor, plcConfig);
    this.config.reload();
    const connection = await this.plcManager.reconfigurePLC(this.config.getPLCConfig(floor));
    return { plc: this.configService.getPlc(floor), connection };
  }
  async update(floor, plcConfig) {
    if (!this.configService.hasPlc(floor)) {
      throw new NotFoundError(`PLC for floor ${floor} not found`, { code: 'PLC_NOT_FOUND' });
    }
    this.configService.updatePlc(floor, plcConfig);
    this.config.reload();
    const connection = await this.plcManager.reconfigurePLC(this.config.getPLCConfig(floor));
    return { plc: this.configService.getPlc(floor), connection };
  }
  async delete(floor) {
    if (!this.configService.hasPlc(floor)) {
      throw new NotFoundError(`PLC for floor ${floor} not found`, { code: 'PLC_NOT_FOUND' });
    }
    const roomCount = this.configService.countRoomsOnFloor(floor);
    if (roomCount > 0) throw new ConflictError(
      `Cannot delete PLC for floor ${floor} while ${roomCount} room(s) are assigned to it`,
      { code: 'PLC_HAS_ASSIGNED_ROOMS', details: { floor, roomCount } }
    );
    this.configService.deletePlc(floor);
    this.config.reload();
    await this.plcManager.disconnectPLC(floor);
    return { success: true, floor };
  }
}
