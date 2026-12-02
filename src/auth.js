import crypto from 'node:crypto';
import { db, nowIso } from './db.js';

const SESSION_COOKIE = 'qwen_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function verifyPassword(password, encoded) {
  if (!encoded || typeof encoded !== 'string') return false;
  const [algorithm, salt, expectedHex] = encoded.split('$');
  if (algorithm !== 'scrypt' || !salt || !expectedHex) return false;
  try {
    const actual = crypto.scryptSync(password, salt, 64).toString('hex');
    return safeEqual(actual, expectedHex);
  } catch {
    return false;
  }
}

export function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return null;
}

function hashSessionToken(rawToken) {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.startsWith('REPLACE_')) throw new Error('SESSION_SECRET is not configured.');
  return crypto.createHmac('sha256', secret).update(rawToken).digest('hex');
}

export function createAdminSession(res) {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(rawToken);
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO admin_sessions (token_hash, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, csrfToken, createdAt, expiresAt);
  const secure = String(process.env.COOKIE_SECURE || 'true').toLowerCase() === 'true';
  res.cookie(SESSION_COOKIE, rawToken, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    path: '/',
    maxAge: SESSION_TTL_MS
  });
  return csrfToken;
}

export function requireAdmin(req, res, next) {
  const rawToken = getCookie(req, SESSION_COOKIE);
  if (!rawToken) return res.status(401).json({ error: { message: 'Admin login required.' } });
  const tokenHash = hashSessionToken(rawToken);
  const session = db.prepare('SELECT * FROM admin_sessions WHERE token_hash = ? AND expires_at > ?')
    .get(tokenHash, nowIso());
  if (!session) return res.status(401).json({ error: { message: 'Session expired. Please log in again.' } });
  req.adminSession = session;
  req.adminTokenHash = tokenHash;
  next();
}

export function requireCsrf(req, res, next) {
  const supplied = req.get('x-csrf-token');
  if (!supplied || !safeEqual(supplied, req.adminSession.csrf_token)) {
    return res.status(403).json({ error: { message: 'CSRF validation failed.' } });
  }
  next();
}

export function destroyAdminSession(req, res) {
  if (req.adminTokenHash) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(req.adminTokenHash);
  }
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: String(process.env.COOKIE_SECURE || 'true').toLowerCase() === 'true',
    sameSite: 'strict',
    path: '/'
  });
}

export function hashApiKey(key) {
  const pepper = process.env.API_KEY_PEPPER;
  if (!pepper || pepper.startsWith('REPLACE_')) throw new Error('API_KEY_PEPPER is not configured.');
  return crypto.createHmac('sha256', pepper).update(key).digest('hex');
}

export function createApiKeyValue() {
  return `qwen_${crypto.randomBytes(32).toString('base64url')}`;
}

export function authenticateApiKey(req, res, next) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return res.status(401).json({ error: { message: 'Missing Bearer API Key.' }, code: 'missing_api_key' });
  let keyHash;
  try {
    keyHash = hashApiKey(match[1].trim());
  } catch (error) {
    return res.status(500).json({ error: { message: error.message } });
  }
  const apiKey = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(keyHash);
  if (!apiKey) return res.status(401).json({ error: { message: 'Invalid or revoked API Key.' }, code: 'invalid_api_key' });

  const today = new Date().toISOString().slice(0, 10);
  const daily = db.prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens
    FROM usage_logs WHERE api_key_id = ? AND substr(created_at, 1, 10) = ?`).get(apiKey.id, today);
  if (apiKey.daily_request_limit > 0 && daily.requests >= apiKey.daily_request_limit) {
    return res.status(429).json({ error: { message: 'Daily request limit reached.' }, code: 'request_limit_reached' });
  }
  if (apiKey.daily_token_limit > 0 && daily.tokens >= apiKey.daily_token_limit) {
    return res.status(429).json({ error: { message: 'Daily token limit reached.' }, code: 'token_limit_reached' });
  }

  req.clientApiKey = apiKey;
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(nowIso(), apiKey.id);
  next();
}

export { SESSION_COOKIE };
