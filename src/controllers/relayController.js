import relayService, { RelayAuthorizationError } from '../services/relayService.js';
import { validateRelayRequest, validateRoomsList } from '../utils/validator.js';
import logger from '../utils/logger.js';
import config from '../utils/configLoader.js';
import stateManager from '../services/stateManager.js';

const SERVICE_UNAVAILABLE_CODES = new Set([
  'PLC_NOT_CONNECTED',
  'PLC_CONNECTION_LOST',
  'PLC_REQUEST_TIMEOUT',
  'PLC_GENERATION_CHANGED',
  'PLC_COMMAND_UNKNOWN',
  'COMMAND_QUEUE_FULL',
  'COMMAND_DEADLINE_EXCEEDED'
]);

const setRelayForRooms = async (req, res, relayType) => {
  try {
    if (!config.app?.write_relay_enabled) {
      return res.status(503).json({ error: 'Write relay functionality is currently disabled' });
    }

    const validation = validateRelayRequest(req.body);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const userRole = req.user?.role;
    const results = [];

    for (const item of req.body) {
      try {
        const result = await relayService.setRelay(item.room, relayType, item.set, userRole);
        results.push(result);
      } catch (error) {
        if (error instanceof RelayAuthorizationError) {
          logger.warn(`Relay control denied for user ${req.user?.id ?? req.user?.username}`);
        } else {
          logger.error(`Failed to set ${relayType} relay for room ${item.room}: ${error.message}`);
        }
        throw error;
      }
    }

    return res.status(200).json(results);
  } catch (error) {
    const statusCode = error instanceof RelayAuthorizationError
      ? 403
      : error.code === 'PLC_VERIFY_FAILED' || error.code === 'PLC_PROTOCOL_ERROR'
        ? 502
        : error.outcome === 'UNKNOWN' || SERVICE_UNAVAILABLE_CODES.has(error.code)
          ? 503
          : 500;
    return res.status(statusCode).json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.outcome ? { outcome: error.outcome } : {})
    });
  }
};

/**
 * POST /api/relay/main/set - Set main relay for rooms
 * Body: [{ room: "201", set: "on" }, ...]
 * Response: [{ room: "201", status: "on", type: "main", timestamp: "..." }, ...]
 */
export const setMainRelay = (req, res) => setRelayForRooms(req, res, 'main');

/**
 * POST /api/relay/sub/set - Set sub relay for rooms
 * Body: [{ room: "201", set: "on" }, ...]
 * Response: [{ room: "201", status: "on", type: "sub", timestamp: "..." }, ...]
 */
export const setSubRelay = (req, res) => setRelayForRooms(req, res, 'sub');

export const restoreSavedRelayStates = async (req, res) => {
  try {
    const result = await relayService.restoreSavedRelayStates();
    const statusCode = result.errors.length > 0 ? 502 : 200;
    return res.status(statusCode).json({
      ...result,
      success: result.errors.length === 0,
      ...(result.errors.length > 0
        ? { error: `Không khôi phục được ${result.errors.length} relay` }
        : {})
    });
  } catch (error) {
    logger.error(`Failed to restore saved relay states: ${error.message}`);
    return res.status(500).json({ error: error.message });
  }
};

/**
 * GET /api/relay/main/get - Get main relay status for 1, many or all rooms
 * Query: ?rooms=201,202 (optional)
 */
export const getMainRelayStatus = (req, res) => {
  try {
    const validation = validateRoomsList(req.query);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const { rooms } = validation;
    const allRoomStates = stateManager.getAllRoomStates();
    const result = {};
    const roomIds = rooms.length === 0 ? Object.keys(allRoomStates) : rooms;

    for (const roomId of roomIds) {
      result[roomId] = allRoomStates[roomId]?.y_output_main ? 'on' : 'off';
    }

    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
