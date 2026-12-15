import db from './database/db.js';
import config from './utils/configLoader.js';
import logger from './utils/logger.js';

import plcManager from './services/plcManager.js';
import commandQueue from './services/commandQueue.js';
import stateManager from './services/stateManager.js';
import monitorService from './services/monitorService.js';
import notificationService from './services/notificationService.js';
import notificationLogger from './services/notificationLogger.js';
import historyLogger from './services/historyLogger.js';
import relayService from './services/relayService.js';
import configService from './services/configService.js';
import userService from './services/userService.js';
import { AuthService } from './services/authService.js';
import { AuthRepository } from './repositories/authRepository.js';

// Transitional composition root: existing infrastructure services retain their
// established singleton lifecycle; application entry points consume them here.
// Authentication is constructed here with an explicit repository dependency.
const authService = new AuthService({
  repository: new AuthRepository(db)
});

export const container = Object.freeze({
  db,
  config,
  logger,
  plcManager,
  commandQueue,
  stateManager,
  monitorService,
  notificationService,
  notificationLogger,
  historyLogger,
  relayService,
  configService,
  userService,
  authService
});

export default container;
