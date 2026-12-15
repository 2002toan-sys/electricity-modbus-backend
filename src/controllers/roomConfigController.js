import { roomConfigurationUseCases } from '../container.js';
import { parseRoomPayload } from '../utils/configPayload.js';

export const getRoomsConfig = (req, res) => {
  try {
    return res.status(200).json(roomConfigurationUseCases.list());
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

export const createRoom = (req, res) => {
  try {
    const parsed = parseRoomPayload(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const room = roomConfigurationUseCases.create(parsed.room);
    return res.status(201).json({ success: true, room });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'Room number already exists' });
    }
    return res.status(error.status || 500).json({ error: error.message });
  }
};

export const updateRoom = (req, res) => {
  try {
    const parsed = parseRoomPayload({ ...req.body, room_number: req.params.room });
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const room = roomConfigurationUseCases.update(parsed.room);
    return res.status(200).json({ success: true, room });
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
};

export const deleteRoom = (req, res) => {
  try {
    const roomNumber = String(req.params.room || '').trim();
    if (!/^[1-9]\d{0,7}$/.test(roomNumber)) {
      return res.status(400).json({ error: 'Invalid room number' });
    }
    const room = roomConfigurationUseCases.delete(roomNumber);
    return res.status(200).json({ success: true, room });
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
};
