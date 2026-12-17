'use strict';

const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const env = process.env;
const isProd = env.NODE_ENV === 'production';

function int(name, def, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Config error: ${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function bool(name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function secret(name) {
  const value = env[name] || '';
  if (value.length >= 32) return value;
  if (isProd) {
    throw new Error(`Config error: ${name} must be set in .env and be at least 32 characters long`);
  }
  // Development only: generate a throwaway secret so `npm run dev` works out of the box.
  // Sessions and TURN credentials become invalid on every restart.
  console.warn(`[config] ${name} is missing or too short; using a random value (development only)`);
  return crypto.randomBytes(32).toString('hex');
}

const port = int('PORT', 3000, 1, 65535);

const allowedOrigins = (env.ALLOWED_ORIGINS || `http://localhost:${port},http://127.0.0.1:${port}`)
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const cookieSecure = bool('COOKIE_SECURE', isProd);

const turnHost = (env.TURN_HOST || '').trim();

const config = {
  root: ROOT,
  isProd,
  host: env.HOST || '127.0.0.1',
  port,
  // Express "trust proxy" setting. "loopback" = trust X-Forwarded-For only when the
  // request comes from Nginx on 127.0.0.1/::1. Never set this to "true" on a server that
  // is directly reachable, or clients can spoof their IP and dodge rate limits.
  trustProxy: env.TRUST_PROXY || 'loopback',
  allowedOrigins,
  jwtSecret: secret('JWT_SECRET'),
  sessionHours: int('SESSION_HOURS', 12, 1, 24 * 30),
  cookieSecure,
  // The __Host- prefix makes the browser refuse the cookie unless it is Secure, has
  // Path=/ and no Domain attribute, which stops subdomains from overwriting it.
  cookieName: cookieSecure ? '__Host-webcall' : 'webcall',
  dbPath: path.resolve(ROOT, env.DB_PATH || 'data/webcall.db'),
  bcryptRounds: int('BCRYPT_ROUNDS', 12, 10, 15),
  callTimeoutMs: int('CALL_TIMEOUT_SECONDS', 30, 10, 120) * 1000,
  reconnectGraceMs: int('RECONNECT_GRACE_SECONDS', 15, 3, 120) * 1000,
  turn: {
    enabled: turnHost !== '',
    host: turnHost,
    secret: turnHost ? secret('TURN_SECRET') : '',
    ttl: int('TURN_TTL_SECONDS', 4 * 3600, 600, 24 * 3600),
    port: int('TURN_PORT', 3478, 1, 65535),
    tlsPort: int('TURN_TLS_PORT', 5349, 1, 65535),
    enableTls: bool('TURN_ENABLE_TLS', true),
  },
};

module.exports = config;
