export class PollingService {
  constructor({
    commandQueue,
    config,
    logger,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
  }) {
    this.commandQueue = commandQueue;
    this.config = config;
    this.logger = logger;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timers = new Map();
    this.skippedTicks = new Map();
    this.readInterval = this.config.app?.polling_interval || 500;
  }

  startFloor(floor, startAddress = 100, count = 2) {
    const key = `floor_${floor}`;
    if (this.timers.has(key)) return;

    this.logger.info(`Starting READ polling for floor ${floor} (${this.readInterval}ms)`);
    const tick = () => {
      if (!this.timers.has(key)) return;
      const command = this.commandQueue.enqueueReadHoldingRegisters(floor, startAddress, count);
      if (!command) {
        this.skippedTicks.set(key, (this.skippedTicks.get(key) || 0) + 1);
      }
      this.timers.set(key, this.setTimeoutFn(tick, this.readInterval));
    };

    this.timers.set(key, null);
    tick();
  }

  stopFloor(floor) {
    const key = `floor_${floor}`;
    const timer = this.timers.get(key);
    if (timer) this.clearTimeoutFn(timer);
    if (this.timers.delete(key)) {
      this.logger.info(`Stopped READ polling for floor ${floor}`);
    }
  }

  refreshFloor(floor) {
    this.stopFloor(floor);
    this.commandQueue.clearQueuedReads(floor);
    const plcConfig = this.config.getPLCConfig(floor);
    if (!plcConfig) return;

    const registers = plcConfig.dataRegisters || { startAddress: 100, count: 2 };
    this.startFloor(floor, registers.startAddress, registers.count);
  }

  updateInterval(interval) {
    this.readInterval = interval;
    const floors = [...this.timers.keys()]
      .map((key) => Number(key.slice('floor_'.length)));
    for (const floor of floors) this.refreshFloor(floor);
  }

  startAll() {
    for (const { floor, dataRegisters } of this.config.plcs) {
      const registers = dataRegisters || { startAddress: 100, count: 2 };
      this.startFloor(floor, registers.startAddress, registers.count);
    }
  }

  stopAll() {
    for (const key of [...this.timers.keys()]) {
      this.stopFloor(Number(key.slice('floor_'.length)));
    }
  }

  destroy() {
    this.stopAll();
    this.skippedTicks.clear();
  }
}
