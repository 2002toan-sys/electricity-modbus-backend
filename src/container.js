import Modbus from 'jsmodbus';
import net from 'node:net';
import axios from 'axios';
import nodemailer from 'nodemailer';

import db from './database/db.js';
import config from './utils/configLoader.js';
import logger from './utils/logger.js';

import { AuthRepository } from './repositories/authRepository.js';
import { RoomStateRepository } from './repositories/roomStateRepository.js';
import { ConfigRepository } from './repositories/configRepository.js';
import { UserRepository } from './repositories/userRepository.js';
import { HistoryRepository } from './repositories/historyRepository.js';
import { NotificationRepository } from './repositories/notificationRepository.js';

import { AuthService } from './services/authService.js';
import { PLCManager } from './services/plcManager.js';
import { CommandQueue } from './services/commandQueue.js';
import { StateManager } from './services/stateManager.js';
import { MonitorService } from './services/monitorService.js';
import { NotificationService } from './services/notificationService.js';
import { RelayService } from './services/relayService.js';
import { ConfigService } from './services/configService.js';
import { UserService } from './services/userService.js';
import { HistoryLogger } from './services/historyLogger.js';
import { NotificationLogger } from './services/notificationLogger.js';

const notificationLogger = new NotificationLogger({ logger, repository: new NotificationRepository(db) });
const historyLogger = new HistoryLogger({ logger, repository: new HistoryRepository(db) });
const configService = new ConfigService({ repository: new ConfigRepository(db) });
const userService = new UserService({ repository: new UserRepository(db) });

// Composition root: all stateful runtime services are created once and wired
// through explicit constructor dependencies. Closures resolve the two
// intentional lifecycle references without dynamic imports or module singletons.
let commandQueue;
let stateManager;

const notificationService = new NotificationService({
  axios,
  nodemailer,
  logger,
  config,
  notificationLogger,
  getStateManager: () => stateManager
});

stateManager = new StateManager({
  logger,
  historyLogger,
  notificationService,
  repository: new RoomStateRepository(db),
  config
});

const plcManager = new PLCManager({
  createSocket: () => new net.Socket(),
  createModbusClient: (socket, slaveId, timeout) => (
    new Modbus.client.TCP(socket, slaveId, timeout)
  ),
  config,
  logger,
  getCommandQueue: () => commandQueue
});

commandQueue = new CommandQueue({
  plcManager,
  stateManager,
  config,
  logger
});

const monitorService = new MonitorService({
  commandQueue,
  stateManager,
  config,
  logger
});

const relayService = new RelayService({
  commandQueue,
  stateManager,
  config,
  logger
});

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
