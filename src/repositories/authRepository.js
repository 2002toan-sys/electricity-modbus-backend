export class AuthRepository {
  constructor(db) {
    if (!db) throw new TypeError('AuthRepository requires a database connection');
    this.db = db;
  }

  findUserForLogin(username) {
    return this.db.prepare(`
      SELECT id, username, password_hash, role, status, token_version
      FROM users WHERE username = ?
    `).get(username);
  }

  createSession({ refreshId, userId, tokenHash, familyId, expiresAt, now, ip, userAgent, tokenId, username }) {
    const insert = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO refresh_tokens (
          id, user_id, token_hash, family_id, expires_at, created_at, ip, user_agent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(refreshId, userId, tokenHash, familyId, expiresAt, now, ip, userAgent);
      this.db.prepare('INSERT INTO auth_tokens (token_id, username, last_activity) VALUES (?, ?, ?)')
        .run(tokenId, username, now);
    });
    insert();
  }

  findAuthenticatedUser({ tokenId, username, userId, tokenVersion }) {
    return this.db.prepare(`
      SELECT users.id, users.username, users.role, users.full_name, users.status,
        users.token_version, users.created_at, users.updated_at, auth_tokens.last_activity
      FROM auth_tokens
      JOIN users ON users.username = auth_tokens.username
      WHERE auth_tokens.token_id = ?
        AND auth_tokens.username = ?
        AND users.id = ?
        AND users.status = 'active'
        AND users.token_version = ?
        AND auth_tokens.revoked_at IS NULL
    `).get(tokenId, username, userId, tokenVersion);
  }

  revokeAccessToken(tokenId) {
    return this.db.prepare('UPDATE auth_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE token_id = ?')
      .run(tokenId);
  }

  updateAccessActivity(tokenId, now) {
    return this.db.prepare('UPDATE auth_tokens SET last_activity = ? WHERE token_id = ?')
      .run(now, tokenId);
  }

  rotateRefreshToken({ currentTokenHash, replacementId, replacementTokenHash, accessTokenId, now, expiresAt, ip, userAgent }) {
    const rotate = this.db.transaction(() => {
      const current = this.db.prepare(`
        SELECT id, user_id, family_id, expires_at, revoked_at
        FROM refresh_tokens WHERE token_hash = ?
      `).get(currentTokenHash);
      if (!current) return { status: 'invalid' };

      if (current.revoked_at != null) {
        this.db.prepare(`
          UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
          WHERE family_id = ?
        `).run(now, current.family_id);
        return { status: 'reuse', userId: current.user_id };
      }
      if (current.expires_at <= now) {
        this.db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?')
          .run(now, current.id);
        return { status: 'invalid', userId: current.user_id };
      }

      const user = this.db.prepare(`
        SELECT id, username, role, full_name, status, token_version, created_at, updated_at
        FROM users WHERE id = ? AND status = 'active'
      `).get(current.user_id);
      if (!user) {
        this.db.prepare(`
          UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
          WHERE family_id = ?
        `).run(now, current.family_id);
        return { status: 'invalid', userId: current.user_id };
      }

      this.db.prepare(`
        INSERT INTO refresh_tokens (
          id, user_id, token_hash, family_id, expires_at, created_at, ip, user_agent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(replacementId, user.id, replacementTokenHash, current.family_id, expiresAt, now, ip, userAgent);

      const update = this.db.prepare(`
        UPDATE refresh_tokens
        SET revoked_at = ?, replaced_by_token_id = ?
        WHERE id = ? AND revoked_at IS NULL
      `).run(now, replacementId, current.id);
      if (update.changes !== 1) throw new Error('Refresh token rotation conflicted');

      this.db.prepare('INSERT INTO auth_tokens (token_id, username, last_activity) VALUES (?, ?, ?)')
        .run(accessTokenId, user.username, now);
      return { status: 'ok', user };
    });
    return rotate();
  }

  revokeRefreshTokenFamily(tokenHash, now) {
    return this.db.prepare(`
      UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
      WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = ?)
    `).run(now, tokenHash);
  }

  logout({ userId, accessTokenId, tokenHash, now }) {
    const revoke = this.db.transaction(() => {
      let revokedUserId = Number.isSafeInteger(userId) ? userId : null;
      if (accessTokenId) {
        this.db.prepare(`
          UPDATE auth_tokens SET revoked_at = CURRENT_TIMESTAMP
          WHERE token_id = ? AND username = (SELECT username FROM users WHERE id = ?)
        `).run(accessTokenId, userId);
      }
      if (tokenHash) {
        const refreshToken = this.db.prepare(
          'SELECT user_id FROM refresh_tokens WHERE token_hash = ?'
        ).get(tokenHash);
        if (revokedUserId === null && refreshToken) revokedUserId = refreshToken.user_id;

        if (Number.isSafeInteger(userId)) {
          this.db.prepare(`
            UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
            WHERE family_id = (
              SELECT family_id FROM refresh_tokens
              WHERE token_hash = ? AND user_id = ?
            )
          `).run(now, tokenHash, userId);
        } else {
          this.db.prepare(`
            UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
            WHERE family_id = (
              SELECT family_id FROM refresh_tokens WHERE token_hash = ?
            )
          `).run(now, tokenHash);
        }
      }
      return revokedUserId;
    });
    return revoke();
  }

  logoutAll(userId, now) {
    const revoke = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE auth_tokens SET revoked_at = CURRENT_TIMESTAMP
        WHERE username = (SELECT username FROM users WHERE id = ?)
          AND revoked_at IS NULL
      `).run(userId);
      this.db.prepare(`
        UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
        WHERE user_id = ?
      `).run(now, userId);
      this.db.prepare(`
        UPDATE users SET token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(userId);
    });
    revoke();
  }

  findActiveUserPassword(username) {
    return this.db.prepare(`
      SELECT id, password_hash FROM users WHERE username = ? AND status = 'active'
    `).get(username);
  }

  updatePasswordAndRevokeSessions({ userId, passwordHash, now }) {
    const update = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE users
        SET password_hash = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(passwordHash, userId);
      this.db.prepare(`
        UPDATE auth_tokens SET revoked_at = CURRENT_TIMESTAMP
        WHERE username = (SELECT username FROM users WHERE id = ?) AND revoked_at IS NULL
      `).run(userId);
      this.db.prepare(`
        UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
        WHERE user_id = ?
      `).run(now, userId);
    });
    update();
  }
}
