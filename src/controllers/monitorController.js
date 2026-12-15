import { monitorUseCases } from '../container.js';

/** GET /api/monitor/rooms */
export const getRoomStates = (req, res) => {
  try {
    return res.status(200).json(monitorUseCases.getRoomStates());
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

/** GET /api/monitor/plc-status */
export const getPlcStatus = (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      data: monitorUseCases.getPlcStatus(),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

/** GET /api/monitor/history */
export const getStateHistory = (req, res) => {
  try {
    const { room, limit = 20, page = 1, startDate, endDate, state, search } = req.query;
    if (typeof search === 'string' && search.length > 100) {
      return res.status(400).json({ error: 'Search query cannot exceed 100 characters' });
    }
    const isValidDate = (value) => {
      if (typeof value !== 'string') return false;
      const datePart = value.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return false;
      const parsedDate = new Date(`${datePart}T00:00:00.000Z`);
      return !Number.isNaN(parsedDate.getTime()) &&
        parsedDate.toISOString().slice(0, 10) === datePart &&
        (value.length === 10 || !Number.isNaN(Date.parse(value)));
    };
    if ((startDate && !isValidDate(startDate)) || (endDate && !isValidDate(endDate))) {
      return res.status(400).json({ error: 'Invalid history date filter' });
    }
    if (startDate && endDate && startDate.slice(0, 10) > endDate.slice(0, 10)) {
      return res.status(400).json({ error: 'Start date must not be after end date' });
    }
    const result = monitorUseCases.getStateHistory({
      room, startDate, endDate, state, search,
      page: parseInt(page) || 1, limit: parseInt(limit) || 20
    });
    return res.status(200).json({
      success: true, data: result.records, pagination: result.pagination,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

/** POST /api/monitor/update-room */
export const updateRoomFromApi = (req, res) => {
  try {
    const result = monitorUseCases.updateRoomFromApi(req.body || {});
    return res.status(200).json(result);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
};
