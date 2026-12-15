import config from '../utils/configLoader.js';

const LOCAL_DEV_ORIGINS = new Set([
  'http://localhost:3001',
  'http://127.0.0.1:3001',
]);

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  const allowedOrigins = config.app?.cors_origins || [];
  return allowedOrigins.includes(origin) ||
    (process.env.NODE_ENV !== 'production' && LOCAL_DEV_ORIGINS.has(origin));
}

export function corsOrigin(origin, callback) {
  return callback(null, isAllowedOrigin(origin));
}
