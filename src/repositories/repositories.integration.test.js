import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { setupServiceTestDatabase } from '../test/serviceTestSetup.js';

const cleanup = await setupServiceTestDatabase();
const { default: db } = await import('../database/db.js');
const { AuthRepository } = await import('./authRepository.js');
const { ConfigRepository } = await import('./configRepository.js');
const { UserRepository } = await import('./userRepository.js');
const { RoomStateRepository } = await import('./roomStateRepository.js');

after(cleanup);

function insertUser(username, role = 'user') {
  const result = db.prepare(`
    INSERT INTO users (username, password_hash, role, status, full_name)
    VALUES (?, ?, ?, 'active', ?)
  `).run(username, 'test-password-hash', role, username);
  return result.lastInsertRowid;
}

function insertRoom(roomNumber, floor = 2) {
  db.prepare(`
    INSERT INTO plcs (floor, ip, port, slave_id, timeout, start_address, register_count, is_active)
    VALUES (?, '127.0.0.1', 502, 1, 1000, 100, 2, 1)
    ON CONFLICT(floor) DO NOTHING
  `).run(floor);
  db.prepare(`
    INSERT INTO rooms (
      room_number, floor, y_main_coil, y_sub_coil, x_input,
      y_output_main, y_output_sub, description, is_active, show_in_ui
    ) VALUES (?, ?, 10, 11, 0, 0, 1, 'Repository test room', 1, 1)
  `).run(roomNumber, floor);
  db.prepare(`
    INSERT INTO room_current_states (room_number, state, state_name)
    VALUES (?, 0, 'Trống')
  `).run(roomNumber);
  db.prepare('INSERT INTO room_desired_states (room_number) VALUES (?)').run(roomNumber);
}

test('AuthRepository rotates refresh tokens atomically and revokes a reused family', () => {
  const repository = new AuthRepository(db);
  const userId = insertUser('auth-repository-test');
  const now = Date.now();

  repository.createSession({
    refreshId: 'refresh-original',
    userId,
    tokenHash: 'hash-original',
    familyId: 'family-reuse-test',
    expiresAt: now + 60_000,
    now,
    ip: '127.0.0.1',
    userAgent: 'integration-test',
    tokenId: 'access-original',
    username: 'auth-repository-test'
  });

  const rotated = repository.rotateRefreshToken({
    currentTokenHash: 'hash-original',
    replacementId: 'refresh-replacement',
    replacementTokenHash: 'hash-replacement',
    accessTokenId: 'access-replacement',
    now: now + 1,
    expiresAt: now + 60_001,
    ip: '127.0.0.1',
    userAgent: 'integration-test'
  });

  assert.equal(rotated.status, 'ok');
  assert.equal(rotated.user.id, userId);
  assert.equal(
    db.prepare('SELECT revoked_at FROM refresh_tokens WHERE id = ?').get('refresh-original').revoked_at,
    now + 1
  );
  assert.equal(
    db.prepare('SELECT replaced_by_token_id FROM refresh_tokens WHERE id = ?').get('refresh-original').replaced_by_token_id,
    'refresh-replacement'
  );
  assert.ok(db.prepare('SELECT token_id FROM auth_tokens WHERE token_id = ?').get('access-replacement'));

  const reused = repository.rotateRefreshToken({
    currentTokenHash: 'hash-original',
    replacementId: 'refresh-should-not-exist',
    replacementTokenHash: 'hash-should-not-exist',
    accessTokenId: 'access-should-not-exist',
    now: now + 2,
    expiresAt: now + 60_002
  });
  assert.equal(reused.status, 'reuse');
  assert.ok(db.prepare('SELECT revoked_at FROM refresh_tokens WHERE id = ?').get('refresh-replacement').revoked_at);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM refresh_tokens WHERE id = ?').get('refresh-should-not-exist').count,
    0
  );
});

test('UserRepository updates identity and revokes sessions in one operation', () => {
  const repository = new UserRepository(db);
  const userId = insertUser('user-repository-before');
  db.prepare('INSERT INTO auth_tokens (token_id, username, last_activity) VALUES (?, ?, ?)')
    .run('user-repository-access', 'user-repository-before', Date.now());
  db.prepare(`
    INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('user-repository-refresh', userId, 'user-repository-hash', 'user-repository-family', Date.now() + 60_000, Date.now());

  const updated = repository.update(userId, {
    username: 'user-repository-after',
    role: 'admin',
    status: 'active',
    fullName: 'Updated Test User',
    passwordHash: null,
    invalidateSessions: true,
    previousUsername: 'user-repository-before'
  });

  assert.equal(updated.username, 'user-repository-after');
  assert.equal(updated.role, 'admin');
  assert.ok(db.prepare('SELECT revoked_at FROM auth_tokens WHERE token_id = ?').get('user-repository-access').revoked_at);
  assert.ok(db.prepare('SELECT revoked_at FROM refresh_tokens WHERE id = ?').get('user-repository-refresh').revoked_at);
});

test('ConfigRepository persists settings and creates room state rows transactionally', () => {
  const repository = new ConfigRepository(db);
  db.prepare('DELETE FROM plcs WHERE floor = 7').run();
  repository.upsertSystemConfigs([
    { key: 'repository.test.setting', value: 'enabled', category: 'test', description: 'Repository integration test' }
  ]);
  assert.equal(repository.getSystemConfigValue('repository.test.setting'), 'enabled');

  repository.createPlc(7, {
    ip: '127.0.0.7',
    port: 502,
    slave_id: 1,
    timeout: 1000,
    start_address: 100,
    register_count: 2
  });
  assert.equal(repository.getPlc(7).ip, '127.0.0.7');

  repository.createRoom({
    room_number: 'repo-test-701',
    floor: 7,
    y_main_coil: 10,
    y_sub_coil: 11,
    x_input: 0,
    y_output_main: 0,
    y_output_sub: 1,
    description: 'Repository integration test',
    is_active: 1,
    show_in_ui: 1
  });

  assert.equal(repository.getRoom('repo-test-701').floor, 7);
  assert.equal(db.prepare('SELECT state_name FROM room_current_states WHERE room_number = ?').get('repo-test-701').state_name, 'Trống');
  assert.ok(db.prepare('SELECT room_number FROM room_desired_states WHERE room_number = ?').get('repo-test-701'));
});

test('RoomStateRepository loads and transactionally persists observed and desired projections', () => {
  insertRoom('repo-test-201');
  const repository = new RoomStateRepository(db);

  assert.ok(repository.findRoomState('repo-test-201'));
  assert.ok(repository.findDesiredRelayState('repo-test-201'));

  repository.saveChanges({
    rooms: [{
      room: 'repo-test-201',
      projection: {
        state: 2,
        stateName: 'Có khách',
        xInput: true,
        yOutputMain: true,
        yOutputSub: false,
        observedAt: '2026-12-15T00:00:00.000Z'
      }
    }],
    desiredStates: [{
      room: 'repo-test-201',
      desired: {
        y_output_main: false,
        y_output_sub: true,
        timestamp: '2026-12-15T00:00:01.000Z'
      }
    }]
  });

  const current = repository.findRoomState('repo-test-201');
  const desired = repository.findDesiredRelayState('repo-test-201');
  assert.equal(current.state, 2);
  assert.equal(current.state_name, 'Có khách');
  assert.equal(current.main_relay_status, 1);
  assert.equal(current.sub_relay_status, 0);
  assert.equal(desired.main_relay_desired, 0);
  assert.equal(desired.sub_relay_desired, 1);
});
