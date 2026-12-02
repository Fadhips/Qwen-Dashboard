import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'node:url';
import { db, nowIso, cleanupOldData } from './db.js';
import {
  createAdminSession, requireAdmin, requireCsrf, destroyAdminSession,
  verifyPassword, authenticateApiKey, createApiKeyValue, hashApiKey
} from './auth.js';
import {
  checkQwenHealth, proxyChat, readUsage, extractTimings, makeAbortTimer
} from './qwen.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const app = express();
const port = Math.max(1, Number.parseInt(process.env.PORT || '3000', 10));
const host = process.env.HOST || '127.0.0.1';
const modelName = process.env.QWEN_MODEL || 'qwen-local';

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.startsWith('REPLACE_')) {
  console.error('SESSION_SECRET is missing. Configure it in .env before starting.');
  process.exit(1);
}
if (!process.env.API_KEY_PEPPER || process.env.API_KEY_PEPPER.startsWith('REPLACE_')) {
  console.error('API_KEY_PEPPER is missing. Configure it in .env before starting.');
  process.exit(1);
}
if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD_HASH || process.env.ADMIN_PASSWORD_HASH.startsWith('REPLACE_')) {
  console.error('ADMIN_USERNAME and ADMIN_PASSWORD_HASH must be configured in .env.');
  process.exit(1);
}

if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(origin && allowedOrigins.includes(origin) ? 204 : 403);
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));

const publicApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: { message: 'API request rate limit reached.' }, code: 'rate_limit_exceeded' }
});
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: { message: 'Too many login attempts. Try again in 15 minutes.' } }
});

function dateDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString();
}
function getDays(value) {
  const parsed = Number.parseInt(value || '7', 10);
  return [7, 30, 90].includes(parsed) ? parsed : 7;
}
function intOrZero(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}
function newRequestId() {
  return `req_${crypto.randomBytes(12).toString('hex')}`;
}
function insertUsage({ requestId, apiKeyId, promptTokens = null, completionTokens = null, totalTokens = null,
  usageStatus = 'unavailable', latencyMs = null, promptTps = null, completionTps = null,
  httpStatus = 502, isStream = false, createdAt, completedAt }) {
  db.prepare(`INSERT OR IGNORE INTO usage_logs
    (request_id, api_key_id, model, endpoint, prompt_tokens, completion_tokens, total_tokens,
     usage_status, latency_ms, prompt_tokens_per_second, completion_tokens_per_second,
     http_status, is_stream, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(requestId, apiKeyId, modelName, '/v1/chat/completions', promptTokens, completionTokens,
      totalTokens, usageStatus, latencyMs, promptTps, completionTps, httpStatus,
      isStream ? 1 : 0, createdAt, completedAt);
}
function sendOpenAIError(res, status, message, code = 'upstream_error') {
  return res.status(status).json({ error: { message, type: 'server_error', code } });
}
function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

// Public OpenAI-compatible API: callers use their own client API key.
app.get('/v1/models', publicApiLimiter, authenticateApiKey, async (req, res) => {
  try {
    res.json({ object: 'list', data: [{ id: modelName, object: 'model', created: 0, owned_by: 'local' }] });
  } catch {
    sendOpenAIError(res, 500, 'Unable to list models.');
  }
});

app.post('/v1/chat/completions', publicApiLimiter, authenticateApiKey, async (req, res) => {
  const requestId = newRequestId();
  const startedAt = Date.now();
  const createdAt = nowIso();
  const clientKey = req.clientApiKey;
  const body = req.body || {};
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendOpenAIError(res, 400, 'The messages field must be a non-empty array.', 'invalid_request_error');
  }
  if (body.messages.length > 100) return sendOpenAIError(res, 400, 'Too many messages.', 'invalid_request_error');
  for (const message of body.messages) {
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role) || typeof message.content !== 'string') {
      return sendOpenAIError(res, 400, 'Each message must contain a supported role and string content.', 'invalid_request_error');
    }
  }
  const isStream = body.stream === true;
  const { controller, timer } = makeAbortTimer();
  let upstream;
  try {
    upstream = await proxyChat({ ...body, model: modelName }, controller.signal);
  } catch (error) {
    clearTimeout(timer);
    const status = error.name === 'AbortError' ? 504 : 502;
    insertUsage({ requestId, apiKeyId: clientKey.id, usageStatus: 'unavailable', latencyMs: Date.now() - startedAt,
      httpStatus: status, isStream, createdAt, completedAt: nowIso() });
    return sendOpenAIError(res, status, error.name === 'AbortError' ? 'Qwen upstream timed out.' : `Unable to connect to Qwen: ${error.message}`);
  }

  if (!upstream.ok) {
    clearTimeout(timer);
    const raw = await upstream.text().catch(() => '');
    const payload = safeJson(raw);
    const status = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
    insertUsage({ requestId, apiKeyId: clientKey.id, usageStatus: 'unavailable', latencyMs: Date.now() - startedAt,
      httpStatus: status, isStream, createdAt, completedAt: nowIso() });
    return res.status(status).json(payload || { error: { message: raw.slice(0, 500) || 'Qwen upstream returned an error.' } });
  }

  res.setHeader('x-request-id', requestId);
  if (isStream) {
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    let buffer = '';
    let usage = null;
    let timings = { promptTps: null, completionTps: null };
    let downstreamClosed = false;
    res.on('close', () => { downstreamClosed = true; });
    const processFrame = (frame) => {
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        const payload = safeJson(data);
        const found = readUsage(payload);
        if (found) usage = found;
        const foundTimings = extractTimings(payload);
        if (foundTimings.promptTps !== null || foundTimings.completionTps !== null) timings = foundTimings;
      }
    };
    const processFrames = () => {
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        processFrame(frame);
      }
    };
    try {
      const decoder = new TextDecoder();
      for await (const chunk of upstream.body) {
        if (downstreamClosed) {
          controller.abort();
          break;
        }
        res.write(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        processFrames();
      }
      buffer += decoder.decode();
      processFrames();
      if (buffer.trim()) processFrame(buffer);
      if (!downstreamClosed) res.end();
      const latency = Date.now() - startedAt;
      insertUsage({ requestId, apiKeyId: clientKey.id,
        promptTokens: usage?.prompt ?? null,
        completionTokens: usage?.completion ?? null,
        totalTokens: usage?.total ?? null,
        usageStatus: downstreamClosed && !usage ? 'incomplete' : (usage ? 'actual' : 'unavailable'),
        latencyMs: latency, promptTps: timings.promptTps, completionTps: timings.completionTps,
        httpStatus: upstream.status, isStream: true, createdAt, completedAt: nowIso() });
    } catch (error) {
      controller.abort();
      if (!res.headersSent) sendOpenAIError(res, 502, 'Streaming from Qwen failed.');
      else if (!res.writableEnded) res.end();
      insertUsage({ requestId, apiKeyId: clientKey.id,
        promptTokens: usage?.prompt ?? null, completionTokens: usage?.completion ?? null,
        totalTokens: usage?.total ?? null, usageStatus: 'incomplete',
        latencyMs: Date.now() - startedAt, promptTps: timings.promptTps,
        completionTps: timings.completionTps, httpStatus: 502, isStream: true,
        createdAt, completedAt: nowIso() });
    } finally {
      clearTimeout(timer);
    }
    return;
  }

  try {
    const raw = await upstream.text();
    const payload = safeJson(raw);
    if (!payload) {
      insertUsage({ requestId, apiKeyId: clientKey.id, usageStatus: 'unavailable', latencyMs: Date.now() - startedAt,
        httpStatus: 502, isStream: false, createdAt, completedAt: nowIso() });
      return sendOpenAIError(res, 502, 'Qwen returned an invalid JSON response.');
    }
    const usage = readUsage(payload);
    const timings = extractTimings(payload);
    insertUsage({ requestId, apiKeyId: clientKey.id,
      promptTokens: usage?.prompt ?? null,
      completionTokens: usage?.completion ?? null,
      totalTokens: usage?.total ?? null,
      usageStatus: usage ? 'actual' : 'unavailable',
      latencyMs: Date.now() - startedAt, promptTps: timings.promptTps,
      completionTps: timings.completionTps, httpStatus: upstream.status,
      isStream: false, createdAt, completedAt: nowIso() });
    return res.status(upstream.status).json(payload);
  } catch (error) {
    insertUsage({ requestId, apiKeyId: clientKey.id, usageStatus: 'unavailable', latencyMs: Date.now() - startedAt,
      httpStatus: 502, isStream: false, createdAt, completedAt: nowIso() });
    return sendOpenAIError(res, 502, `Failed to process Qwen response: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
});

// Admin authentication.
app.post('/admin/api/login', loginLimiter, (req, res) => {
  const username = String(req.body?.username || '');
  const password = String(req.body?.password || '');
  const expectedUsername = process.env.ADMIN_USERNAME || '';
  const usernameOk = username.length <= 128 && username === expectedUsername;
  const passwordOk = password.length <= 1024 && verifyPassword(password, process.env.ADMIN_PASSWORD_HASH);
  if (!usernameOk || !passwordOk) return res.status(401).json({ error: { message: 'Username or password is incorrect.' } });
  const csrfToken = createAdminSession(res);
  return res.json({ ok: true, username: expectedUsername, csrfToken });
});

app.get('/admin/api/session', requireAdmin, (req, res) => {
  res.json({ authenticated: true, username: process.env.ADMIN_USERNAME, csrfToken: req.adminSession.csrf_token });
});

app.post('/admin/api/logout', requireAdmin, requireCsrf, (req, res) => {
  destroyAdminSession(req, res);
  res.json({ ok: true });
});

// Overview and analytics.
app.get('/admin/api/overview', requireAdmin, (req, res) => {
  const days = getDays(req.query.days);
  const since = dateDaysAgo(days);
  const totals = db.prepare(`SELECT
    COUNT(*) AS total_requests,
    SUM(CASE WHEN http_status >= 200 AND http_status < 400 THEN 1 ELSE 0 END) AS successful_requests,
    SUM(CASE WHEN http_status >= 400 OR http_status IS NULL THEN 1 ELSE 0 END) AS failed_requests,
    COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
    COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
    COALESCE(SUM(total_tokens), 0) AS total_tokens,
    AVG(latency_ms) AS avg_latency_ms,
    AVG(prompt_tokens_per_second) AS avg_prompt_tps,
    AVG(completion_tokens_per_second) AS avg_completion_tps,
    SUM(CASE WHEN usage_status != 'actual' THEN 1 ELSE 0 END) AS incomplete_usage
    FROM usage_logs WHERE created_at >= ?`).get(since);
  const lifetime = db.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens FROM usage_logs').get();
  const keys = db.prepare(`SELECT
    COUNT(*) AS total,
    SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS active
    FROM api_keys`).get();
  const today = new Date().toISOString().slice(0, 10);
  const todayStats = db.prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens
    FROM usage_logs WHERE substr(created_at,1,10)=?`).get(today);
  res.json({ rangeDays: days, totals: { ...totals, avg_latency_ms: Math.round(totals.avg_latency_ms || 0),
    avg_prompt_tps: totals.avg_prompt_tps ? Number(totals.avg_prompt_tps.toFixed(2)) : null,
    avg_completion_tps: totals.avg_completion_tps ? Number(totals.avg_completion_tps.toFixed(2)) : null },
    lifetime, keys, today: todayStats });
});

app.get('/admin/api/analytics', requireAdmin, (req, res) => {
  const days = getDays(req.query.days);
  const since = dateDaysAgo(days);
  const rows = db.prepare(`SELECT substr(created_at,1,10) AS day,
    COUNT(*) AS requests,
    COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
    COALESCE(SUM(completion_tokens),0) AS completion_tokens,
    COALESCE(SUM(total_tokens),0) AS total_tokens
    FROM usage_logs WHERE created_at >= ? GROUP BY substr(created_at,1,10) ORDER BY day`).all(since);
  res.json({ days, data: rows });
});

app.get('/admin/api/usage', requireAdmin, (req, res) => {
  const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page || '1', 10)));
  const limit = Math.max(10, Math.min(100, Number.parseInt(req.query.limit || '20', 10)));
  const keyId = req.query.keyId ? Number.parseInt(req.query.keyId, 10) : null;
  const status = req.query.status ? String(req.query.status) : null;
  const where = [];
  const params = [];
  if (Number.isInteger(keyId) && keyId > 0) { where.push('u.api_key_id = ?'); params.push(keyId); }
  if (status === 'success') where.push('u.http_status >= 200 AND u.http_status < 400');
  if (status === 'error') where.push('u.http_status >= 400');
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS count FROM usage_logs u ${clause}`).get(...params).count;
  const rows = db.prepare(`SELECT u.id,u.request_id,u.model,u.endpoint,u.prompt_tokens,u.completion_tokens,
    u.total_tokens,u.usage_status,u.latency_ms,u.prompt_tokens_per_second,u.completion_tokens_per_second,
    u.http_status,u.is_stream,u.created_at,u.completed_at,a.name AS api_key_name,a.key_prefix
    FROM usage_logs u LEFT JOIN api_keys a ON a.id=u.api_key_id ${clause}
    ORDER BY u.id DESC LIMIT ? OFFSET ?`).all(...params, limit, (page - 1) * limit);
  res.json({ page, limit, total, pages: Math.ceil(total / limit), data: rows });
});

app.get('/admin/api/usage/export.csv', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT u.request_id,a.name AS api_key_name,u.model,u.prompt_tokens,u.completion_tokens,
    u.total_tokens,u.usage_status,u.latency_ms,u.http_status,u.is_stream,u.created_at
    FROM usage_logs u LEFT JOIN api_keys a ON a.id=u.api_key_id ORDER BY u.id DESC LIMIT 10000`).all();
  const columns = ['request_id','api_key_name','model','prompt_tokens','completion_tokens','total_tokens','usage_status','latency_ms','http_status','is_stream','created_at'];
  const csv = [columns.join(','), ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="qwen-usage-export.csv"');
  res.send(csv);
});

// API Key management.
app.get('/admin/api/keys', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT a.id,a.name,a.key_prefix,a.daily_request_limit,a.daily_token_limit,
    a.created_at,a.last_used_at,a.revoked_at,
    COUNT(u.id) AS total_requests,
    COALESCE(SUM(u.total_tokens),0) AS total_tokens
    FROM api_keys a LEFT JOIN usage_logs u ON u.api_key_id=a.id
    GROUP BY a.id ORDER BY a.id DESC`).all();
  res.json({ data: rows });
});

app.post('/admin/api/keys', requireAdmin, requireCsrf, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: { message: 'Name is required (maximum 80 characters).' } });
  const dailyRequestLimit = intOrZero(req.body?.dailyRequestLimit);
  const dailyTokenLimit = intOrZero(req.body?.dailyTokenLimit);
  if (dailyRequestLimit > 1000000 || dailyTokenLimit > 1000000000) return res.status(400).json({ error: { message: 'Limit is too high.' } });
  const key = createApiKeyValue();
  const hash = hashApiKey(key);
  const result = db.prepare(`INSERT INTO api_keys (name,key_hash,key_prefix,daily_request_limit,daily_token_limit,created_at)
    VALUES (?,?,?,?,?,?)`).run(name, hash, key.slice(0, 13), dailyRequestLimit, dailyTokenLimit, nowIso());
  return res.status(201).json({ ok: true, id: result.lastInsertRowid, key, warning: 'Copy this key now. It will not be shown again.' });
});

app.patch('/admin/api/keys/:id', requireAdmin, requireCsrf, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: { message: 'Invalid key ID.' } });
  const existing = db.prepare('SELECT * FROM api_keys WHERE id=?').get(id);
  if (!existing) return res.status(404).json({ error: { message: 'API Key not found.' } });
  const name = req.body?.name === undefined ? existing.name : String(req.body.name).trim();
  const reqLimit = req.body?.dailyRequestLimit === undefined ? existing.daily_request_limit : intOrZero(req.body.dailyRequestLimit);
  const tokenLimit = req.body?.dailyTokenLimit === undefined ? existing.daily_token_limit : intOrZero(req.body.dailyTokenLimit);
  if (!name || name.length > 80 || reqLimit > 1000000 || tokenLimit > 1000000000) return res.status(400).json({ error: { message: 'Invalid API Key settings.' } });
  db.prepare('UPDATE api_keys SET name=?,daily_request_limit=?,daily_token_limit=? WHERE id=?')
    .run(name, reqLimit, tokenLimit, id);
  res.json({ ok: true });
});

app.delete('/admin/api/keys/:id', requireAdmin, requireCsrf, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: { message: 'Invalid key ID.' } });
  const result = db.prepare('UPDATE api_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(nowIso(), id);
  if (!result.changes) return res.status(404).json({ error: { message: 'Active API Key not found.' } });
  res.json({ ok: true });
});

app.get('/admin/api/health', requireAdmin, async (req, res) => {
  const health = await checkQwenHealth();
  res.json({ app: 'ok', checkedAt: nowIso(), model: modelName, upstream: health });
});

// App static files.
app.use(express.static(path.join(rootDir, 'public'), { etag: true, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.get('*', (req, res) => res.sendFile(path.join(rootDir, 'public', 'index.html')));

app.use((error, req, res, next) => {
  console.error(`[${nowIso()}] ${error.message}`);
  if (res.headersSent) return next(error);
  const status = error.status || 500;
  res.status(status).json({ error: { message: status >= 500 ? 'Internal server error.' : error.message } });
});

cleanupOldData();
const retentionTimer = setInterval(cleanupOldData, 24 * 60 * 60 * 1000);
retentionTimer.unref();

const server = app.listen(port, host, () => {
  console.log(`Qwen dashboard listening on http://${host}:${port}`);
  console.log(`Public OpenAI-compatible API: /v1`);
  console.log(`Admin dashboard: /`);
});

function shutdown() {
  clearInterval(retentionTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
