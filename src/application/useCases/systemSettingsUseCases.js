export class SystemSettingsUseCases {
  constructor({ configService, config, commandQueue, notificationService }) {
    Object.assign(this, { configService, config, commandQueue, notificationService });
  }
  getAll() { return this.configService.getAllSystemConfigs(); }
  getValue(key) { return this.configService.getSystemConfigValue(key); }
  getConfig() { return this.config; }
  apply(entries, changedFields) {
    const previous = {
      port: this.config.app.port,
      keepAliveTimeout: this.config.app.http_keep_alive_timeout,
      rateLimitWindowMs: this.config.rateLimit.windowMs,
      rateLimitMaxRequests: this.config.rateLimit.maxRequests
    };
    this.configService.upsertSystemConfigs(entries);
    this.config.reload();
    if (changedFields.polling_interval !== undefined) {
      this.commandQueue.updatePollingInterval(this.config.app.polling_interval);
    }
    if ([
      'telegram_enabled', 'telegram_bot_token', 'telegram_chat_id', 'email_enabled',
      'email_service', 'email_user', 'email_password', 'email_to'
    ].some(field => changedFields[field] !== undefined)) {
      this.notificationService.reloadTelegramConfig();
      this.notificationService.reloadEmailConfig();
    }
    if (Object.keys(changedFields).some(field => field.startsWith('state_transition:'))) {
      this.notificationService.reloadStateTransitionMessages();
    }
    return {
      restartRequired: this.config.app.port !== previous.port ||
        this.config.app.http_keep_alive_timeout !== previous.keepAliveTimeout ||
        this.config.rateLimit.windowMs !== previous.rateLimitWindowMs ||
        this.config.rateLimit.maxRequests !== previous.rateLimitMaxRequests
    };
  }
  async testTelegram() { return this.notificationService.testTelegram(); }
}
