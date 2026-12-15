export class NotificationRepository {
  constructor(db) {
    this.db = db;
    this.insertStmt = db.prepare(`
      INSERT OR REPLACE INTO notifications (id, room_number, message, state_name, timestamp, is_read)
      VALUES (@id, @room_number, @message, @state_name, @timestamp, @is_read)
    `);
    this.selectAllStmt = db.prepare(`
      SELECT id, room_number, message, state_name, timestamp, is_read
      FROM notifications
      ORDER BY timestamp DESC
      LIMIT ?
    `);
    this.updateReadStmt = db.prepare(`
      UPDATE notifications SET is_read = ? WHERE id = ?
    `);
    this.deleteAllStmt = db.prepare('DELETE FROM notifications');
  }

  save(record) { return this.insertStmt.run(record); }
  findRecent(limit = 100) { return this.selectAllStmt.all(limit); }
  updateRead(id, read) { return this.updateReadStmt.run(read ? 1 : 0, id.toString()); }
  deleteAll() { return this.deleteAllStmt.run(); }
}
