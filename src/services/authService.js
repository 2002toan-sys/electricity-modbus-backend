import { createHash, randomBytes, randomUUID } from 'node:crypto';
import db from '../database/db.js';
import { AuthRepository } from '../repositories/authRepository.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import { createAccessToken, verifyAccessToken } from '../utils/jwt.js';

const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

function hashRefreshToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function newRefreshToken() {
  return randomBytes(48).toString('base64url');
}

export class AuthService {
  constructor({
    repository,
    db: database = db,
    hashPasswordFn = hashPassword,
    verifyPasswordFn = verifyPassword,
    createAccessTokenFn = createAccessToken,
    verifyAccessTokenFn = verifyAccessToken
  } = {}) {
    this.repository = repository || new AuthRepository(database);
    this.hashPassword = hashPasswordFn;
    this.verifyPassword = verifyPasswordFn;
    this.createAccessToken = createAccessTokenFn;
    this.verifyAccessToken = verifyAccessTokenFn;
  }

  getUserForLogin(username) {
    return this.repository.findUserForLogin(username);
  }

  async verifyCredentials(password, user) {
    if (!user) {
      await this.verifyPassword(password, AuthService.dummyPasswordHash);
      return false;
    }
    const valid = await this.verifyPassword(password, user.password_hash);
    return valid && user.status === 'active';
  }

  async createSession(user, context = {}) {
    const refreshToken = newRefreshToken();
    const familyId = randomUUID();
    const refreshId = randomUUID();
    const tokenId = randomUUID();
    const now = Date.now();

    this.repository.createSession({
      refreshId,
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      familyId,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
      now,
      ip: context.ip || null,
      userAgent: typeof context.userAgent === 'string' ? context.userAgent.slice(0, 512) : null,
      tokenId,
      username: user.username
    });

    return {
      accessToken: this.createAccessToken(user, tokenId, now),
      refreshToken,
      refreshTokenExpiresAt: now + REFRESH_TOKEN_TTL_MS,
      user: this.toPublicUser(user)
    };
  }

  async login(username, password, context = {}) {
    const user = this.getUserForLogin(username.trim());
    const validPassword = await this.verifyCredentials(password, user);
    if (!user || !validPassword) return { status: 'invalid', userId: user?.id ?? null };
    return { status: 'ok', ...(await this.createSession(user, context)) };
  }

  authenticateToken(token, { updateActivity = true } = {}) {
    const claims = this.verifyAccessToken(token);
    if (!claims) return null;

    const user = this.repository.findAuthenticatedUser({
      tokenId: claims.jti,
      username: claims.username,
      userId: claims.userId,
      tokenVersion: claims.tv
    });
    if (!user) return null;

    const now = Date.now();
    if (!Number.isFinite(user.last_activity) || now - user.last_activity >= ACCESS_TOKEN_TTL_MS) {
      this.repository.revokeAccessToken(claims.jti);
      return null;
    }
    if (updateActivity) this.repository.updateAccessActivity(claims.jti, now);

    return { user: this.toPublicUser(user), tokenId: claims.jti };
  }

  rotateRefreshToken(rawToken, context = {}) {
    if (typeof rawToken !== 'string' || rawToken.length < 60) return { status: 'invalid' };

    const replacementToken = newRefreshToken();
    const replacementId = randomUUID();
    const accessTokenId = randomUUID();
    const now = Date.now();
    const result = this.repository.rotateRefreshToken({
      currentTokenHash: hashRefreshToken(rawToken),
      replacementId,
      replacementTokenHash: hashRefreshToken(replacementToken),
      accessTokenId,
      now,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
      ip: context.ip || null,
      userAgent: typeof context.userAgent === 'string' ? context.userAgent.slice(0, 512) : null
    });
    if (result.status !== 'ok') return result;

    return {
      status: 'ok',
      accessToken: this.createAccessToken(result.user, accessTokenId, now),
      refreshToken: replacementToken,
      refreshTokenExpiresAt: now + REFRESH_TOKEN_TTL_MS,
      user: this.toPublicUser(result.user)
    };
  }

  revokeRefreshToken(rawToken) {
    if (typeof rawToken !== 'string') return;
    this.repository.revokeRefreshTokenFamily(hashRefreshToken(rawToken), Date.now());
  }

  logout(userId, accessTokenId, rawRefreshToken) {
    return this.repository.logout({
      userId,
      accessTokenId,
      tokenHash: typeof rawRefreshToken === 'string' ? hashRefreshToken(rawRefreshToken) : null,
      now: Date.now()
    });
  }

  logoutAll(userId) {
    this.repository.logoutAll(userId, Date.now());
  }

  async changePassword(username, currentPassword, newPassword) {
    const user = this.repository.findActiveUserPassword(username);
    if (!user || !(await this.verifyPassword(currentPassword, user.password_hash))) return false;

    const passwordHash = await this.hashPassword(newPassword);
    this.repository.updatePasswordAndRevokeSessions({
      userId: user.id,
      passwordHash,
      now: Date.now()
    });
    return true;
  }

  toPublicUser(user) {
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      full_name: user.full_name ?? null
    };
  }
}

AuthService.dummyPasswordHash = '$2b$12$aHLYXOBfp4k5A3lBZZ2gyuJYt35/ZySaE5q29XUR8KFyHODS/6tw6';

export default new AuthService();
