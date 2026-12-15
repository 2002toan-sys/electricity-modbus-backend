import logger from '../utils/logger.js';
import db from '../database/db.js';
import { HistoryRepository } from '../repositories/historyRepository.js';

export class HistoryLogger {
  constructor({ logger: loggerInstance, db: database, repository }) {
    this.logger = loggerInstance;
    this.repository = repository || new HistoryRepository(database);
  }

  logStateChange(room, floor, previousStateName, newStateName, message, triggerSource = 'modbus') {
    const timestamp = new Date().toISOString();
    const prevState = previousStateName || 'Unknown';
    const newState = newStateName || 'Unknown';
    const roomStr = (room || '').toString();
    const floorNum = parseInt(floor) || 0;

    try {
      this.repository.insert({
        timestamp,
        room_number: roomStr,
        floor: floorNum,
        previous_state: prevState,
        new_state: newState,
        message: message || '',
        trigger_source: triggerSource
      });
      this.logger.debug(`History logged to SQLite: Room ${room} ${prevState} → ${newState}`);
    } catch (error) {
      this.logger.error(`Failed to log history to SQLite: ${error.message}`);
    }
  }

  getHistory(optionsOrRoom = null, limitParam = 20) {
    let options = {};
    if (typeof optionsOrRoom === 'object' && optionsOrRoom !== null) {
      options = optionsOrRoom;
    } else if (optionsOrRoom !== null) {
      options = { room: optionsOrRoom, limit: limitParam };
    }

    const limitNum = Math.max(1, Math.min(parseInt(options.limit) || 20, 500));
    try {
      return this.repository.findHistory(options);
    } catch (error) {
      this.logger.error(`Failed to query history from SQLite: ${error.message}`);
      return {
        records: [],
        pagination: { page: 1, limit: limitNum, total: 0, totalPages: 1 }
      };
    }
  }

  getHistoryByDateRange(room, startDate, endDate) {
    return this.getHistory({ room, startDate, endDate, limit: 1000 }).records;
  }
}

export default new HistoryLogger({ logger, db });
