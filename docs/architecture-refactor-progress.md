# Architecture Refactor Progress

## Branch and safety boundary

- Working branch: `refactor/architecture-p0`
- Base branch: `main`
- This work is isolated from `main`; do not deploy this branch until the full test suite and hardware validation pass.
- The refactor is incremental. Public HTTP routes, response payloads, Modbus mappings, polling behavior, command ordering, relay interlock, WRITE/VERIFY, and auto-restore policy must remain compatible.

## Changes implemented

### 1. Relay controller no longer depends on StateManager

- Added `RelayService.getMainRelayStatuses(rooms)`.
- `relayController` delegates status lookup to RelayService.
- Removed direct StateManager import from relayController.
- Added a service test for querying selected rooms and all rooms.

Flow is now:

`HTTP Controller → RelayService → StateManager`

### 2. Room state persistence extracted

Added `src/repositories/roomStateRepository.js`.

Responsibilities moved from StateManager:
- Prepare SQL statements for room current state and desired relay state.
- Load all room states and desired relay states.
- Load a single room and its desired relay state.
- Persist observed and desired projections in one SQLite transaction.

StateManager remains responsible for in-memory projections, snapshot decoding/application, transition handling, dirty-state retry scheduling, and exposing state queries. It no longer contains SQL statements.

### 3. User persistence extracted

Added `src/repositories/userRepository.js`.

- UserService retains validation, password hashing, last-admin protection, self-account restrictions, and session invalidation policy.
- UserRepository owns user SQL queries and the transaction that updates user data and revokes sessions.
- UserService now accepts its repository through constructor injection.

### 4. Configuration persistence extracted

Added `src/repositories/configRepository.js`.

- ConfigService is now an application-service facade.
- ConfigRepository owns SQL for system settings, PLC configuration, room configuration, and room-state row initialization.
- Existing ConfigService method names and return values are preserved for current controllers.

### 5. History persistence extracted

Added `src/repositories/historyRepository.js`.

- HistoryRepository owns the insert statement and filtered/paginated history query.
- HistoryLogger retains timestamp/default normalization, logging, compatibility method, and established empty-result fallback.
- Vietnam-time date filtering (`+7 hours`), search terms, ordering, page clamping, and response shape are preserved.

### 6. Notification persistence extracted

Added `src/repositories/notificationRepository.js`.

- NotificationRepository owns notification insert/read/list/delete SQL.
- NotificationLogger retains public method names, row-to-API mapping, logging, and existing success/failure return values.
- Added focused NotificationLogger tests for persistence mapping, read status, clearing, and failure fallbacks.

### 7. Authentication persistence extracted

Added `src/repositories/authRepository.js`.

- AuthRepository owns user lookup, access-token activity/revocation, refresh-token persistence, logout, logout-all, and password-session invalidation SQL.
- Refresh-token rotation and reuse detection remain inside a single SQLite transaction. The replacement token insert, old-token revocation/linkage, and access-token insert are committed atomically.
- AuthService retains token generation/hashing, password verification, JWT creation/verification, session policy, and public-user mapping.
- AuthService accepts an injected repository; the application container constructs the active instance with AuthRepository.

### 8. Transitional application composition root

Added `src/container.js`.

- Application entry points (app, controllers, and authentication middleware) now resolve shared service instances through one container module.
- AuthService is explicitly constructed with AuthRepository.
- Existing hardware-facing services still use their established module-level singleton lifecycle. This is an intentional transitional step, not full constructor-injected composition for every infrastructure service.

### 9. Shared application errors

Added `src/errors/AppError.js` and migrated UserServiceError and RelayAuthorizationError to it.

- Existing HTTP status and response body contracts are retained.
- The global error middleware remains the fallback for uncaught errors; many controllers still intentionally map errors locally to preserve their existing API payloads.

## Current target layering

```text
HTTP Routes
   |
Controllers
   |
Application Services
   |-------------------|
   |                   |
RelayService       ConfigService / UserService
   |                   |
StateManager       Repositories
   |                   |
Repositories        SQLite

Infrastructure:
PLCManager → CommandQueue → PollingService
MonitorService → Socket.IO
NotificationService / HistoryLogger
```

This is a modular monolith with layered boundaries; it is not a microservices migration.

## Remaining work

The main persistence boundaries are now extracted, but the architecture is not fully constructor-injected or fully verified. Remaining work:

1. Extend AppError adoption to remaining application/domain failures and progressively remove duplicated controller try/catch blocks where the API response contract permits. Express 5 forwards rejected async route handlers to the error middleware.
2. Add further focused failure-path coverage for AuthRepository, ConfigRepository, UserRepository, RoomStateRepository, and SQLite transaction/retry behavior.
3. Run the full test suite, API integration tests, migration tests, Modbus simulator tests, and hardware canary before merge/deployment.

## Required verification before merge

Run in a clean checkout of this branch:

```bash
npm ci
npm test
```

Also perform:
- API integration tests for login/refresh/logout, users, settings, rooms, PLC config, monitoring, and relay control.
- SQLite migration test against a copy of an existing production-like database.
- Fault injection for database write failures and retry behavior.
- Modbus simulator tests for queue serialization, stale generations, disconnect during WRITE, VERIFY mismatch, and interlock transaction behavior.
- Hardware canary only after code tests pass, with `write_relay_enabled` and `auto_restore_relays` controlled under an approved maintenance procedure.

## Important status

The current working branch has now passed a local `npm test` run, including `src/authRoutes.integration.test.js`. A successful local test run is not a substitute for a clean checkout, CI, Modbus simulator, or hardware canary. Treat this branch as **refactor in progress / not production-ready** until those checks complete.


---

## P0 update — constructor-injected runtime composition

Updated on 2026-12-15.

The previous transitional singleton wiring described in section 8 has been replaced on branch `refactor/architecture-p0`:

- `src/container.js` is now the composition root and constructs the active runtime graph explicitly.
- `PLCManager`, `CommandQueue`, `StateManager`, `MonitorService`, `NotificationService`, and `RelayService` are instantiated through their exported classes with constructor dependencies.
- `AuthService`, `ConfigService`, `UserService`, `HistoryLogger`, and `NotificationLogger` are also composed with explicit repositories.
- Removed module-level default singleton instances from the six runtime services above.
- Removed PLCManager's dynamic import of CommandQueue and NotificationService's dynamic import of StateManager. Their lifecycle references are now supplied as closures by the composition root.
- StateManager now requires an explicit room-state repository rather than silently constructing one from a module-level database import.

The PLC-facing implementation methods were not intentionally changed: queue execution, polling, connection generations, reconnect timers, write/verify handling, interlock, and relay restore logic remain in their existing classes.

### P0 verification status

- [x] Runtime dependency graph is composed in one place.
- [x] Runtime service modules no longer export module-level singleton instances.
- [x] Repository-backed application services are constructed with explicit repositories.
- [x] Full test suite and syntax/runtime validation.
- [ ] Modbus simulator regression tests and hardware canary.

GitHub Actions has previously reported that jobs were not started because the account is locked due to a billing issue. A local `npm test` run now passes, but CI and a clean checkout remain required before deployment.


---

## P0 update — application use cases and regression coverage

Updated on 2026-12-15.

Added constructor-injected application use cases under `src/application/useCases/`:

- `MonitorUseCases`: room-state projection, PLC status, history query, and API-fed snapshot orchestration.
- `PlcConfigurationUseCases`: PLC create/update/delete, configuration reload, and connection reconfiguration/disconnect.
- `RoomConfigurationUseCases`: room create/update/deactivate, active-PLC policy, configuration reload, and state initialization.
- `RelayUseCases`: relay write policy and delegation of set/restore/status operations.
- `SystemSettingsUseCases`: settings persistence, runtime reload, polling interval update, notification configuration reload, and Telegram test dispatch.

The composition root now constructs and exports these use cases. Monitor, PLC configuration, room configuration, relay, and system settings controllers call the application use cases rather than coordinating PLCManager, CommandQueue, StateManager, and runtime configuration side effects themselves. HTTP validation and response formatting remain in controllers.

Removed remaining default singleton exports from ConfigService and UserService; both are now instantiated by the composition root with explicit repositories.

Added `src/application/useCases/useCases.test.js` covering snapshot register bit packing/generation propagation, unknown-room rejection, PLC configuration orchestration order, active-PLC room policy, relay delegation, and system-settings side effects.

### P0 verification status

- [x] Application use cases added and registered in the composition root.
- [x] Controllers moved to use-case entry points for monitor, PLC configuration, room configuration, relay, and system settings.
- [x] Focused use-case tests added.
- [x] Test suite execution and API regression confirmation.

GitHub Actions run for the latest commit `22b5165ff785c013cbe382b5307de44cc6724059` failed before a runner was allocated (`runner_id: 0`, zero steps). A local `npm test` run now passes 102 tests, but CI and a clean checkout remain required. Re-run `npm ci && npm test` once GitHub billing is unlocked or from a clean local checkout. Keep the branch out of production until that verification succeeds.


Additional DI cleanup in the same P0 pass:

- Removed the remaining default singleton instances from `HistoryLogger` and `NotificationLogger`.
- Both loggers now require explicit `logger` and repository dependencies.
- Updated their focused tests to construct `HistoryRepository` and `NotificationRepository` explicitly.
- The composition root is now the sole owner of the active instances of these stateful services.


---

## P0/P1 update — typed application and domain errors

Updated on 2026-12-15.

- Expanded `AppError` with optional `cause` and `details`, retaining `status`, `code`, and `isOperational`.
- Added typed errors: `ValidationError`, `NotFoundError`, `ConflictError`, `ForbiddenError`, `ServiceUnavailableError`, and `ExternalServiceError`.
- Migrated monitor, PLC configuration, and room configuration use cases from ad-hoc `Object.assign(new Error(...), { status })` errors to typed `AppError` subclasses with stable machine-readable codes.
- Migrated relay service configuration/verification failures to `AppError` while preserving the relay controller's existing status/code mapping and response payload behavior.
- Preserved `UserServiceError` compatibility and assigned a specific `USER_NOT_FOUND` code for missing users.
- Added unit coverage for error metadata, cause propagation, typed HTTP statuses/codes, and use-case validation errors.

Local `npm test` now passes 102 tests. GitHub Actions still has not allocated a runner because of the previously reported account billing lock. Run `npm ci && npm test` on a clean checkout before merge; API contract and Modbus regression validation remain mandatory.


---

## P0 review fixes — local verification

Updated on 2026-12-15.

The branch review found five failures in the refactor test suite:

- `src/container.js` declared `db`, `config`, `logger`, and other container names twice.
- Repository integration setup tried to create PLC floor 7 although the test database already seeded floor 7.
- `insertRoom()` supplied only one SQL parameter for a two-parameter room insert.
- HistoryLogger test constructed the logger with `db` instead of its required repository.
- NotificationLogger failure test constructed the logger with `db` instead of its required repository.

All five issues were corrected:

- Renamed the database/config/logger imports in the composition root and exported container aliases through explicit named exports.
- Removed the seeded PLC floor 7 before the repository integration test creates it.
- Passed both `roomNumber` and `floor` to the room insert statement.
- Updated HistoryLogger and NotificationLogger tests to construct explicit repositories.

Local verification on `refactor/architecture-p0`:

```text
npm test
102 tests
102 passed
0 failed
```

The container also imports successfully with the required auth/runtime environment.

Remaining verification:

- Run `npm ci && npm test` from a clean checkout.
- Run API integration tests against a clean database.
- Run Modbus simulator and hardware canary checks before merge.
