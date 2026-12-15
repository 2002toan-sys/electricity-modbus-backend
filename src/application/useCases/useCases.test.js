import assert from 'node:assert/strict';
import test from 'node:test';
import { MonitorUseCases } from './monitorUseCases.js';
import { PlcConfigurationUseCases } from './plcConfigurationUseCases.js';
import { RoomConfigurationUseCases } from './roomConfigurationUseCases.js';
import { RelayUseCases } from './relayUseCases.js';
import { SystemSettingsUseCases } from './systemSettingsUseCases.js';
import { AppError } from '../../errors/AppError.js';

test('MonitorUseCases preserves register bit packing and snapshot orchestration', () => {
  const calls = [];
  const mapping = { floor: 2, x_input: 3, y_output_main: 1, y_output_sub: 4 };
  const useCases = new MonitorUseCases({
    config: { getRoomMapping: () => mapping, roomMap: new Map() },
    plcManager: { getConnectionStatus: () => ({ generation: 7 }) },
    stateManager: {
      applyPlcSnapshot: value => calls.push(['snapshot', value]),
      getRoomState: () => ({ state: 1 }),
      getCoilState: () => ({ y_output_main: true })
    },
    monitorService: { emitStateUpdate: (...args) => calls.push(['emit', ...args]) },
    historyLogger: { getHistory: () => ({ records: [], pagination: {} }) }
  });

  const result = useCases.updateRoomFromApi({
    room: 201, xInput: true, yMain: true, ySub: false
  });
  assert.equal(calls[0][1].floor, 2);
  assert.deepEqual(calls[0][1].registers, [8, 2]);
  assert.equal(calls[0][1].generation, 7);
  assert.equal(calls[0][1].source, 'api');
  assert.equal(calls[1][0], 'emit');
  assert.equal(result.room, '201');
  assert.deepEqual(result.state, { state: 1 });
});

test('MonitorUseCases rejects unknown rooms without touching PLC state', () => {
  const useCases = new MonitorUseCases({
    config: { getRoomMapping: () => null },
    plcManager: {}, stateManager: {}, monitorService: {}, historyLogger: {}
  });
  assert.throws(() => useCases.updateRoomFromApi({ room: '999' }), {
    message: 'Room 999 not found in mapping', status: 400
  });
});

test('PlcConfigurationUseCases persists, reloads and reconfigures in order', async () => {
  const calls = [];
  const service = {
    hasPlc: () => false,
    createPlc: (...args) => calls.push(['create', ...args]),
    getPlc: () => ({ floor: 2 })
  };
  const useCases = new PlcConfigurationUseCases({
    configService: service,
    config: { reload: () => calls.push(['reload']), getPLCConfig: () => ({ floor: 2 }) },
    plcManager: { reconfigurePLC: async value => { calls.push(['reconfigure', value]); return { status: 'reconnecting' }; } }
  });
  const result = await useCases.create(2, { ip: '127.0.0.1' });
  assert.deepEqual(calls.map(call => call[0]), ['create', 'reload', 'reconfigure']);
  assert.deepEqual(result.plc, { floor: 2 });
});

test('RoomConfigurationUseCases enforces active PLC before creating a room', () => {
  let created = false;
  const useCases = new RoomConfigurationUseCases({
    configService: { hasActivePlc: () => false, createRoom: () => { created = true; } },
    config: { reload() {} },
    stateManager: { loadRoomState() {} }
  });
  assert.throws(() => useCases.create({ room_number: '201', floor: 2, is_active: true }), {
    status: 400
  });
  assert.equal(created, false);
});

test('RelayUseCases delegates relay commands and exposes write policy', async () => {
  const calls = [];
  const useCases = new RelayUseCases({
    config: { app: { write_relay_enabled: true } },
    relayService: { setRelay: async (...args) => { calls.push(args); return { status: 'VERIFIED' }; } }
  });
  assert.equal(useCases.isWriteEnabled(), true);
  assert.deepEqual(await useCases.setRelay('201', 'main', true, 'admin'), { status: 'VERIFIED' });
  assert.deepEqual(calls, [['201', 'main', true, 'admin']]);
});

test('SystemSettingsUseCases applies settings and refreshes only affected runtime services', () => {
  const calls = [];
  const config = {
    app: { port: 3000, http_keep_alive_timeout: 5000, polling_interval: 500 },
    rateLimit: { windowMs: 60000, maxRequests: 100 },
    reload: () => calls.push('reload')
  };
  const useCases = new SystemSettingsUseCases({
    config,
    configService: { upsertSystemConfigs: entries => calls.push(['persist', entries]) },
    commandQueue: { updatePollingInterval: value => calls.push(['polling', value]) },
    notificationService: {
      reloadTelegramConfig: () => calls.push('telegram'),
      reloadEmailConfig: () => calls.push('email'),
      reloadStateTransitionMessages: () => calls.push('transitions')
    }
  });
  const result = useCases.apply([{ key: 'app.polling_interval', value: '750' }], {
    polling_interval: '750'
  });
  assert.equal(result.restartRequired, false);
  assert.deepEqual(calls.map(call => Array.isArray(call) ? call[0] : call), [
    'persist', 'reload', 'polling'
  ]);
});
