import db from '../database/db.js';
import { UserRepository } from '../repositories/userRepository.js';
import { hashPassword } from '../utils/password.js';
import { AppError } from '../errors/AppError.js';

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;

class UserServiceError extends AppError {
  constructor(message, status) {
    super(message, { status, code: 'USER_VALIDATION_ERROR' });
    this.name = 'UserServiceError';
  }
}

function validateUser(
  { username, role, status = 'active', full_name: fullName },
  { requirePassword, password } = {}
) {
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
    throw new UserServiceError(
      'Username must be 3-32 characters and contain only letters, numbers, dots, underscores, or hyphens',
      400
    );
  }
  if (role !== 'admin' && role !== 'user') {
    throw new UserServiceError('Role must be admin or user', 400);
  }
  if (!['active', 'disabled'].includes(status)) {
    throw new UserServiceError('Status must be active or disabled', 400);
  }
  if (fullName != null && (typeof fullName !== 'string' || fullName.trim().length > 100)) {
    throw new UserServiceError('Full name must be at most 100 characters', 400);
  }
  if ((requirePassword || password !== undefined) &&
      (typeof password !== 'string' || password.length < 8 || password.length > 128)) {
    throw new UserServiceError('Password must be between 8 and 128 characters', 400);
  }
}

export class UserService {
  constructor({ repository, hashPasswordFn = hashPassword }) {
    if (!repository) throw new TypeError('UserService requires a user repository');
    this.repository = repository;
    this.hashPassword = hashPasswordFn;
  }

  listUsers() {
    return this.repository.list();
  }

  async createUser({ username, role, status = 'active', fullName, password }) {
    validateUser({ username, role, status, full_name: fullName }, { requirePassword: true, password });
    const passwordHash = await this.hashPassword(password);
    return this.repository.create({
      username: username.trim(),
      passwordHash,
      role,
      status,
      fullName: fullName?.trim() || null
    });
  }

  getUserById(id) {
    return this.repository.findById(id);
  }

  getUserIdentityById(id) {
    return this.repository.findIdentityById(id);
  }

  countAdmins() {
    return this.repository.countAdmins();
  }

  async updateUser(id, { username, role, status, fullName, password }) {
    const existing = this.getUserIdentityById(id);
    if (!existing) throw new UserServiceError('User not found', 404);
    const updatedStatus = status ?? existing.status;
    validateUser({ username, role, status: updatedStatus, full_name: fullName }, { password });
    if (password !== undefined && password !== '' &&
        (typeof password !== 'string' || password.length < 8 || password.length > 128)) {
      throw new UserServiceError('Password must be between 8 and 128 characters', 400);
    }
    const passwordHash = password ? await this.hashPassword(password) : null;
    const invalidateSessions = existing.username !== username.trim() ||
      existing.role !== role ||
      existing.status !== updatedStatus ||
      Boolean(password);

    return this.repository.update(id, {
      username: username.trim(),
      role,
      status: updatedStatus,
      fullName: fullName?.trim() || null,
      passwordHash,
      invalidateSessions,
      previousUsername: existing.username
    });
  }

  updateUserAsAdmin(id, data, requesterUsername) {
    const existing = this.getUserIdentityById(id);
    if (!existing) throw new UserServiceError('User not found', 404);
    validateUser(data, { password: data.password });
    if (existing.username === requesterUsername && data.username !== existing.username) {
      throw new UserServiceError('You cannot change your own username', 400);
    }
    if (existing.username === requesterUsername && data.role !== existing.role) {
      throw new UserServiceError('You cannot change your own role', 400);
    }
    if (existing.role === 'admin' && data.role !== 'admin' && this.countAdmins() <= 1) {
      throw new UserServiceError('Cannot demote the last admin account', 400);
    }
    return this.updateUser(id, {
      username: data.username,
      role: data.role,
      status: data.status ?? existing.status,
      fullName: data.full_name,
      password: data.password
    });
  }

  deleteUserAsAdmin(id, requesterUsername) {
    const user = this.getUserIdentityById(id);
    if (!user) throw new UserServiceError('User not found', 404);
    if (user.username === requesterUsername) {
      throw new UserServiceError('You cannot delete your own account', 400);
    }
    if (user.role === 'admin' && this.countAdmins() <= 1) {
      throw new UserServiceError('Cannot delete the last admin account', 400);
    }
    return this.repository.delete(id);
  }
}

export { UserServiceError };
export default new UserService({ repository: new UserRepository(db) });
