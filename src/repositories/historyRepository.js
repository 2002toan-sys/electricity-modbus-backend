export class HistoryRepository {
  constructor(db) {
    this.db = db;
    this.insertStmt = db.prepare(`
      INSERT INTO room_history (timestamp, room_number, floor, previous_state, new_state, message, trigger_source)
      VALUES (@timestamp, @room_number, @floor, @previous_state, @new_state, @message, @trigger_source)
    `);
  }

  insert(record) {
    return this.insertStmt.run(record);
  }

  findHistory(options = {}) {
    const {
      room, startDate, endDate, state, search,
      page = 1, limit = 20
    } = options;
    const limitNum = Math.max(1, Math.min(parseInt(limit) || 20, 500));
    const pageNum = Math.max(1, parseInt(page) || 1);
    const whereClauses = [];
    const params = [];

    if (room && room !== 'all') {
      whereClauses.push('room_number = ?');
      params.push(room.toString());
    }
    if (startDate) {
      whereClauses.push("date(timestamp, '+7 hours') >= date(?)");
      params.push(startDate.slice(0, 10));
    }
    if (endDate) {
      whereClauses.push("date(timestamp, '+7 hours') <= date(?)");
      params.push(endDate.slice(0, 10));
    }
    if (state && state !== 'all') {
      whereClauses.push('new_state = ?');
      params.push(state);
    }
    if (typeof search === 'string' && search.trim()) {
      const searchableFields = `
        coalesce(room_number, '') || ' ' ||
        coalesce(CAST(floor AS TEXT), '') || ' ' ||
        coalesce(previous_state, '') || ' ' ||
        coalesce(new_state, '') || ' ' ||
        coalesce(message, '') || ' ' ||
        coalesce(trigger_source, '')
      `;
      for (const term of search.trim().split(/\\s+/)) {
        whereClauses.push(`instr(lower(${searchableFields}), lower(?)) > 0`);
        params.push(term);
      }
    }

    const whereStr = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const countRow = this.db.prepare(
      `SELECT COUNT(*) as total FROM room_history ${whereStr}`
    ).get(...params);
    const total = countRow ? countRow.total : 0;
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const safePage = Math.min(pageNum, totalPages);
    const offset = (safePage - 1) * limitNum;

    const records = this.db.prepare(`
      SELECT id, timestamp, room_number as room, floor, previous_state, new_state, message, trigger_source
      FROM room_history
      ${whereStr}
      ORDER BY datetime(timestamp) DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limitNum, offset);

    return {
      records,
      pagination: { page: safePage, limit: limitNum, total, totalPages }
    };
  }
}
