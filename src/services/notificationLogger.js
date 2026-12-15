import logger from '../utils/logger.js';
import db from '../database/db.js';
import { NotificationRepository } from '../repositories/notificationRepository.js';

export class NotificationLogger {
  constructor({ logger: loggerInstance = logger, db: database = db, repository } = {}) {
    this.logger = loggerInstance;
    this.repository = repository || new NotificationRepository(database);
  }

  saveNotification(notification) {
    try {
      const { id, room, message, stateName, timestamp, read } = notification;
      const notifId = id ? id.toString() : Date.now().toString();
      const time = timestamp || new Date().toISOString();
      const isRead = read ? 1 : 0;
      const roomStr = (room || '').toString();

      this.repository.save({
        id: notifId,
        room_number: roomStr,
        message: message || '',
        state_name: stateName || '',
        timestamp: time,
        is_read: isRead
      });

      this.logger.debug(`Notification saved to SQLite: Room ${room}`);
      return { id: notifId, room: roomStr, message, stateName, timestamp: time, read: Boolean(isRead) };
    } catch (error) {
      this.logger.error(`Failed to save notification: ${error.message}`);
      return null;
    }
  }

  loadNotifications(limit = 100) {
    try {
      return this.repository.findRecent(limit).map(row => ({
        id: row.id,
        room: row.room_number,
        message: row.message,
        stateName: row.state_name,
        timestamp: row.timestamp,
        read: Boolean(row.is_read)
      }));
    } catch (error) {
      this.logger.error(`Failed to load notifications from SQLite: ${error.message}`);
      return [];
    }
  }

  updateNotificationReadStatus(notificationId, read) {
    try {
      this.repository.updateRead(notificationId, read);
      this.logger.debug(`Notification ${notificationId} updated in SQLite (read: ${read})`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to update notification in SQLite: ${error.message}`);
      return false;
    }
  }

  clearAllNotifications() {
    try {
      this.repository.deleteAll();
      this.logger.info('All notifications cleared from SQLite');
      return true;
    } catch (error) {
      this.logger.error(`Failed to clear notifications: ${error.message}`);
      return false;
    }
  }
}

export default new NotificationLogger();
