import Modbus from 'jsmodbus';
import net from 'node:net';
import axios from 'axios';
import nodemailer from 'nodemailer';

import database from './database/db.js';
import runtimeConfig from './utils/configLoader.js';
import runtimeLogger from './utils/logger.js';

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
import { MonitorUseCases } from './application/useCases/monitorUseCases.js';
import { PlcConfigurationUseCases } from './application/useCases/plcConfigurationUseCases.js';
import { RoomConfigurationUseCases } from './application/useCases/roomConfigurationUseCases.js';
import { RelayUseCases } from './application/useCases/relayUseCases.js';
import { SystemSettingsUseCases } from './application/useCases/systemSettingsUseCases.js';

const notificationLoggerInstance = new NotificationLogger({
  logger: runtimeLogger,
  repository: new NotificationRepository(database)
});
const historyLoggerInstance = new HistoryLogger({
  logger: runtimeLogger,
  repository: new HistoryRepository(database)
});
const configServiceInstance = new ConfigService({
  repository: new ConfigRepository(database)
});
const userServiceInstance = new UserService({
  repository: new UserRepository(database)
});

// Composition root: all stateful runtime services are created once and wired
// through explicit constructor dependencies. Closures resolve the two
// intentional lifecycle references without dynamic imports or module singletons.
let commandQueueInstance;
let stateManagerInstance;

const notificationServiceInstance = new NotificationService({
  axios,
  nodemailer,
  logger: runtimeLogger,
  config: runtimeConfig,
  notificationLogger: notificationLoggerInstance,
  getStateManager: () => stateManagerInstance
});

stateManagerInstance = new StateManager({
  logger: runtimeLogger,
  historyLogger: historyLoggerInstance,
  notificationService: notificationServiceInstance,
  repository: new RoomStateRepository(database),
  config: runtimeConfig
});

const plcManagerInstance = new PLCManager({
  createSocket: () => new net.Socket(),
  createModbusClient: (socket, slaveId, timeout) => (
    new Modbus.client.TCP(socket, slaveId, timeout)
  ),
  config: runtimeConfig,
  logger: runtimeLogger,
  getCommandQueue: () => commandQueueInstance
});

commandQueueInstance = new CommandQueue({
  plcManager: plcManagerInstance,
  stateManager: stateManagerInstance,
  config: runtimeConfig,
  logger: runtimeLogger
});

const monitorServiceInstance = new MonitorService({
  commandQueue: commandQueueInstance,
  stateManager: stateManagerInstance,
  config: runtimeConfig,
  logger: runtimeLogger
});

const relayServiceInstance = new RelayService({
  commandQueue: commandQueueInstance,
  stateManager: stateManagerInstance,
  config: runtimeConfig,
  logger: runtimeLogger
});

const authServiceInstance = new AuthService({
  repository: new AuthRepository(database)
});

const monitorUseCasesInstance = new MonitorUseCases({
  stateManager: stateManagerInstance,
  plcManager: plcManagerInstance,
  historyLogger: historyLoggerInstance,
  config: runtimeConfig,
  monitorService: monitorServiceInstance
});
const plcConfigurationUseCasesInstance = new PlcConfigurationUseCases({
  configService: configServiceInstance,
  config: runtimeConfig,
  plcManager: plcManagerInstance
});
const roomConfigurationUseCasesInstance = new RoomConfigurationUseCases({
  configService: configServiceInstance,
  config: runtimeConfig,
  stateManager: stateManagerInstance
});
const relayUseCasesInstance = new RelayUseCases({
  relayService: relayServiceInstance,
  config: runtimeConfig
});
const systemSettingsUseCasesInstance = new SystemSettingsUseCases({
  configService: configServiceInstance,
  config: runtimeConfig,
  commandQueue: commandQueueInstance,
  notificationService: notificationServiceInstance
});

export const container = Object.freeze({
  db: database,
  config: runtimeConfig,
  logger: runtimeLogger,
  plcManager: plcManagerInstance,
  commandQueue: commandQueueInstance,
  stateManager: stateManagerInstance,
  monitorService: monitorServiceInstance,
  notificationService: notificationServiceInstance,
  notificationLogger: notificationLoggerInstance,
  historyLogger: historyLoggerInstance,
  relayService: relayServiceInstance,
  configService: configServiceInstance,
  userService: userServiceInstance,
  authService: authServiceInstance,
  monitorUseCases: monitorUseCasesInstance,
  plcConfigurationUseCases: plcConfigurationUseCasesInstance,
  roomConfigurationUseCases: roomConfigurationUseCasesInstance,
  relayUseCases: relayUseCasesInstance,
  systemSettingsUseCases: systemSettingsUseCasesInstance
});

export const db = container.db;
export const config = container.config;
export const logger = container.logger;
export const plcManager = container.plcManager;
export const commandQueue = container.commandQueue;
export const stateManager = container.stateManager;
export const monitorService = container.monitorService;
export const notificationService = container.notificationService;
export const notificationLogger = container.notificationLogger;
export const historyLogger = container.historyLogger;
export const relayService = container.relayService;
export const configService = container.configService;
export const userService = container.userService;
export const authService = container.authService;
export const monitorUseCases = container.monitorUseCases;
export const plcConfigurationUseCases = container.plcConfigurationUseCases;
export const roomConfigurationUseCases = container.roomConfigurationUseCases;
export const relayUseCases = container.relayUseCases;
export const systemSettingsUseCases = container.systemSettingsUseCases;

export default container;
