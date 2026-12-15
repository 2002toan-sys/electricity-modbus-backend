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
      throw Object.assign(new Error(`PLC for floor ${floor} already exists`), { status: 409 });
    }
    this.configService.createPlc(floor, plcConfig);
    this.config.reload();
    const connection = await this.plcManager.reconfigurePLC(this.config.getPLCConfig(floor));
    return { plc: this.configService.getPlc(floor), connection };
  }
  async update(floor, plcConfig) {
    if (!this.configService.hasPlc(floor)) {
      throw Object.assign(new Error(`PLC for floor ${floor} not found`), { status: 404 });
    }
    this.configService.updatePlc(floor, plcConfig);
    this.config.reload();
    const connection = await this.plcManager.reconfigurePLC(this.config.getPLCConfig(floor));
    return { plc: this.configService.getPlc(floor), connection };
  }
  async delete(floor) {
    if (!this.configService.hasPlc(floor)) {
      throw Object.assign(new Error(`PLC for floor ${floor} not found`), { status: 404 });
    }
    const roomCount = this.configService.countRoomsOnFloor(floor);
    if (roomCount > 0) throw Object.assign(new Error(
      `Cannot delete PLC for floor ${floor} while ${roomCount} room(s) are assigned to it`
    ), { status: 409 });
    this.configService.deletePlc(floor);
    this.config.reload();
    await this.plcManager.disconnectPLC(floor);
    return { success: true, floor };
  }
}
