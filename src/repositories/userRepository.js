const publicUserFields = 'id, username, role, full_name, status, created_at, updated_at';

export class UserRepository {
  constructor(db) {
    if (!db) throw new TypeError('UserRepository requires a database');
    this.db = db;
  }

  list() {
    return this.db.prepare(`SELECT ${publicUserFields} FROM users ORDER BY id`).all();
  }

  create({ username, passwordHash, role, status, fullName }) {
    const result = this.db.prepare(`
      INSERT INTO users (username, password_hash, role, status, full_name)
      VALUES (?, ?, ?, ?, ?)
    `).run(username, passwordHash, role, status, fullName);
    return this.findById(result.lastInsertRowid);
  }

  findById(id) {
    return this.db.prepare(`SELECT ${publicUserFields} FROM users WHERE id = ?`).get(id);
  }

  findIdentityById(id) {
    return this.db.prepare('SELECT id, username, role, status FROM users WHERE id = ?').get(id);
  }

  countAdmins() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
  }

  update(id, { username, role, status, fullName, passwordHash, invalidateSessions, previousUsername }) {
    const updateUser = this.db.transaction(() => {
      if (invalidateSessions) {
        this.db.prepare(`
          UPDATE auth_tokens SET revoked_at = CURRENT_TIMESTAMP
          WHERE username = ? AND revoked_at IS NULL
        `).run(previousUsername);
        this.db.prepare(`
          UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
          WHERE user_id = ?
        `).run(Date.now(), id);
      }
      this.db.prepare(`
        UPDATE users
        SET username = ?, role = ?, status = ?, full_name = ?,
            password_hash = COALESCE(?, password_hash),
            token_version = token_version + ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        username, role, status, fullName, passwordHash,
        invalidateSessions ? 1 : 0, id
      );
    });
    updateUser();
    return this.findById(id);
  }

  delete(id) {
    return this.db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  }
}
