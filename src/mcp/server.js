import { timingSafeEqual } from 'node:crypto';
import { monitorUseCases, relayUseCases } from '../container.js';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const ACCEPTED_PROTOCOL_VERSIONS = new Set([
  MCP_PROTOCOL_VERSION,
  '2024-11-05'
]);

const toolDefinitions = [
  {
    name: 'get_room_status',
    description: 'Read current state and relay status for all rooms or one room.',
    inputSchema: {
      type: 'object',
      properties: { room: { type: 'string', description: 'Optional room number.' } },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'get_plc_status',
    description: 'Read connection status for configured PLCs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'get_room_history',
    description: 'Read room state history, optionally filtered by room and date range.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Optional room number.' },
        startDate: { type: 'string', description: 'Optional ISO date or timestamp.' },
        endDate: { type: 'string', description: 'Optional ISO date or timestamp.' },
        page: { type: 'integer', minimum: 1, default: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'control_relay',
    description: 'Set one room relay to on or off. This sends a real command to the hotel PLC.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', minLength: 1, description: 'Room number.' },
        relay: { type: 'string', enum: ['main', 'sub'] },
        state: { type: 'string', enum: ['on', 'off'] }
      },
      required: ['room', 'relay', 'state'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }
];

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function tokenMatches(candidate, configured) {
  if (typeof candidate !== 'string' || typeof configured !== 'string' || !configured) return false;
  const candidateBuffer = Buffer.from(candidate);
  const configuredBuffer = Buffer.from(configured);
  return candidateBuffer.length === configuredBuffer.length &&
    timingSafeEqual(candidateBuffer, configuredBuffer);
}

function sendRpcResult(res, id, result, protocolVersion = MCP_PROTOCOL_VERSION) {
  res.set('MCP-Protocol-Version', protocolVersion)
    .status(200)
    .type('application/json')
    .send({ jsonrpc: '2.0', id, result });
}

function sendToolResult(res, id, data, protocolVersion) {
  sendRpcResult(res, id, {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    isError: false
  }, protocolVersion);
}

function sendToolError(res, id, error, protocolVersion) {
  sendRpcResult(res, id, {
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    isError: true
  }, protocolVersion);
}

function requireObjectArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('Tool arguments must be an object');
  }
  return args;
}

function validateRoom(room) {
  if (typeof room !== 'string' || !/^\d{1,10}$/.test(room)) {
    throw new TypeError('room must be a room number containing 1 to 10 digits');
  }
}

function validateHistoryDate(value, name) {
  if (value === undefined) return;
  if (typeof value !== 'string') throw new TypeError(`${name} must be an ISO date or timestamp`);
  const datePart = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    throw new TypeError(`${name} must be an ISO date or timestamp`);
  }
  const parsedDate = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== datePart ||
      (value.length > 10 && Number.isNaN(Date.parse(value)))) {
    throw new TypeError(`${name} must be an ISO date or timestamp`);
  }
}

function getRoomStatus(args) {
  const { room } = requireObjectArguments(args);
  const rooms = monitorUseCases.getRoomStates();
  if (room === undefined) return rooms;
  validateRoom(room);
  const result = rooms.filter(item => String(item.room) === room);
  if (result.length === 0) throw new Error(`Room ${room} was not found`);
  return result[0];
}

function getPlcStatus(args) {
  requireObjectArguments(args);
  return monitorUseCases.getPlcStatus();
}

function getRoomHistory(args) {
  const { room, startDate, endDate, page = 1, limit = 20 } = requireObjectArguments(args);
  if (room !== undefined) validateRoom(room);
  validateHistoryDate(startDate, 'startDate');
  validateHistoryDate(endDate, 'endDate');
  if (startDate && endDate && startDate.slice(0, 10) > endDate.slice(0, 10)) {
    throw new TypeError('startDate must not be after endDate');
  }
  if (!Number.isInteger(page) || page < 1) throw new TypeError('page must be a positive integer');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError('limit must be an integer from 1 to 100');
  }
  return monitorUseCases.getStateHistory({ room, startDate, endDate, page, limit });
}

async function controlRelay(args) {
  const { room, relay, state } = requireObjectArguments(args);
  validateRoom(room);
  if (!['main', 'sub'].includes(relay)) throw new TypeError('relay must be main or sub');
  if (!['on', 'off'].includes(state)) throw new TypeError('state must be on or off');
  if (!relayUseCases.isWriteEnabled()) throw new Error('Relay writes are disabled in backend settings');
  return relayUseCases.setRelay(room, relay, state, 'admin');
}

const toolHandlers = {
  get_room_status: getRoomStatus,
  get_plc_status: getPlcStatus,
  get_room_history: getRoomHistory,
  control_relay: controlRelay
};

async function handleMcpRequest(req, res) {
  const accept = req.get('accept') || '';
  if (!accept.includes('application/json') && !accept.includes('*/*')) {
    return res.status(406).json({ error: 'Accept must include application/json' });
  }

  const message = req.body;
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return res.status(400).json(jsonRpcError(null, -32600, 'Invalid JSON-RPC request'));
  }

  const hasId = Object.hasOwn(message, 'id');
  const id = hasId ? message.id : null;
  if (hasId && !['string', 'number'].includes(typeof id)) {
    return res.status(400).json(jsonRpcError(null, -32600, 'Invalid JSON-RPC id'));
  }

  const requestVersion = req.get('mcp-protocol-version');
  if (requestVersion && !ACCEPTED_PROTOCOL_VERSIONS.has(requestVersion)) {
    return res.status(400).json({ error: 'Unsupported MCP protocol version' });
  }
  const responseVersion = requestVersion || MCP_PROTOCOL_VERSION;

  if (message.method.startsWith('notifications/')) {
    return res.set('MCP-Protocol-Version', responseVersion).status(202).end();
  }
  if (!hasId) return res.status(400).json(jsonRpcError(null, -32600, 'Request id is required'));

  if (message.method === 'initialize') {
    const requestedVersion = message.params?.protocolVersion;
    const protocolVersion = ACCEPTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return sendRpcResult(res, id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'hotel-modbus-mcp', version: '1.0.0' },
      instructions: 'Use read tools for monitoring. Call control_relay only when the user clearly specified the room, relay, and desired state.'
    }, protocolVersion);
  }

  if (message.method === 'ping') return sendRpcResult(res, id, {}, responseVersion);

  if (message.method === 'tools/list') {
    return sendRpcResult(res, id, { tools: toolDefinitions }, responseVersion);
  }

  if (message.method === 'tools/call') {
    const { name, arguments: args = {} } = message.params || {};
    const handler = toolHandlers[name];
    if (!handler) return sendToolError(res, id, new Error(`Unknown tool: ${name || '(missing)'}`), responseVersion);
    try {
      return sendToolResult(res, id, await handler(args), responseVersion);
    } catch (error) {
      return sendToolError(res, id, error, responseVersion);
    }
  }

  return res.set('MCP-Protocol-Version', responseVersion)
    .status(200)
    .json(jsonRpcError(id, -32601, `Method not found: ${message.method}`));
}

export function registerMcpEndpoint(app) {
  app.all('/mcp', async (req, res) => {
    if (req.method !== 'POST') {
      return res.status(405).set('Allow', 'POST').json({ error: 'MCP endpoint accepts POST requests only' });
    }

    const configuredToken = process.env.MCP_ACCESS_TOKEN;
    if (typeof configuredToken !== 'string' || configuredToken.length < 32) {
      return res.status(503).json({ error: 'MCP endpoint is not configured' });
    }

    const match = (req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
    if (!match || !tokenMatches(match[1], configuredToken)) {
      return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Unauthorized' });
    }

    try {
      await handleMcpRequest(req, res);
    } catch (error) {
      return res.status(500).json({ error: 'MCP request failed' });
    }
  });
}
