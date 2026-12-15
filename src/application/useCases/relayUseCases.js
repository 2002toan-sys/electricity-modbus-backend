export class RelayUseCases {
  constructor({ relayService, config }) {
    this.relayService = relayService;
    this.config = config;
  }
  isWriteEnabled() { return Boolean(this.config.app?.write_relay_enabled); }
  setRelay(room, relayType, value, role) {
    return this.relayService.setRelay(room, relayType, value, role);
  }
  restoreSavedRelayStates() { return this.relayService.restoreSavedRelayStates(); }
  getMainRelayStatuses(rooms) { return this.relayService.getMainRelayStatuses(rooms); }
}
