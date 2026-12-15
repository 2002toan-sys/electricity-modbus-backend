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
RoomStateRepository   SQLite
   |
RoomStateRepository
   |
SQLite

Infrastructure:
PLCManager → CommandQueue → PollingService
MonitorService → Socket.IO
NotificationService / HistoryLogger
```

This is a modular monolith with layered boundaries; it is not a microservices migration.

## Remaining work

The repository extraction is not yet complete. Candidate next steps, in order:

1. Extract AuthService SQL into AuthRepository without changing refresh-token rotation/reuse detection atomicity.
2. Introduce an explicit application composition root for service/repository construction and progressively remove module-level singleton wiring.
3. Reduce direct infrastructure imports in MonitorController and configuration controllers through application query/use-case services.
4. Standardize async error handling and application error types without changing established API error payloads.
5. Add focused tests for each repository and service, then run the complete suite and integration tests.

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

No test suite has been run as part of these GitHub-only edits. A successful GitHub commit is not evidence that the code compiles or that runtime behavior is correct. Treat this branch as **refactor in progress / not production-ready** until verification is complete.
