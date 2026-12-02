const timeoutMs = Math.max(1000, Number.parseInt(process.env.QWEN_TIMEOUT_MS || '120000', 10));

export function qwenUrl(pathname) {
  const base = (process.env.QWEN_BASE_URL || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
  return `${base}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
}

export function qwenHeaders(extra = {}) {
  const headers = { ...extra };
  const key = process.env.QWEN_INTERNAL_API_KEY;
  if (key && !key.startsWith('REPLACE_')) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: options.signal || controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function checkQwenHealth() {
  const started = Date.now();
  try {
    const response = await fetchWithTimeout(qwenUrl('/models'), {
      method: 'GET',
      headers: qwenHeaders()
    });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); } catch { payload = null; }
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - started,
      models: payload?.data?.map((model) => model.id) || [],
      error: response.ok ? null : (payload?.error?.message || text.slice(0, 180) || 'Upstream error')
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      latencyMs: Date.now() - started,
      models: [],
      error: error.name === 'AbortError' ? 'Qwen upstream timeout' : error.message
    };
  }
}

export function readUsage(payload) {
  const usage = payload?.usage;
  if (!usage || !Number.isFinite(Number(usage.prompt_tokens)) || !Number.isFinite(Number(usage.completion_tokens))) {
    return null;
  }
  const prompt = Math.max(0, Math.trunc(Number(usage.prompt_tokens)));
  const completion = Math.max(0, Math.trunc(Number(usage.completion_tokens)));
  const total = Number.isFinite(Number(usage.total_tokens))
    ? Math.max(0, Math.trunc(Number(usage.total_tokens)))
    : prompt + completion;
  return { prompt, completion, total };
}

export function extractTimings(payload) {
  const timings = payload?.timings;
  if (!timings) return { promptTps: null, completionTps: null };
  const promptN = Number(timings.prompt_n);
  const predictedN = Number(timings.predicted_n);
  const promptMs = Number(timings.prompt_ms);
  const predictedMs = Number(timings.predicted_ms);
  return {
    promptTps: Number.isFinite(promptN) && promptMs > 0 ? promptN / (promptMs / 1000) : null,
    completionTps: Number.isFinite(predictedN) && predictedMs > 0 ? predictedN / (predictedMs / 1000) : null
  };
}

export async function proxyModels() {
  return fetchWithTimeout(qwenUrl('/models'), { headers: qwenHeaders() });
}

export async function proxyChat(body, signal) {
  const url = qwenUrl('/chat/completions');
  const headers = qwenHeaders({ 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' });
  const safeBody = { ...body, model: process.env.QWEN_MODEL || 'qwen-local' };
  if (safeBody.stream && String(process.env.QWEN_STREAM_INCLUDE_USAGE || 'true').toLowerCase() === 'true') {
    safeBody.stream_options = { ...(safeBody.stream_options || {}), include_usage: true };
  }
  const maxTokens = Math.max(1, Number.parseInt(process.env.MAX_COMPLETION_TOKENS || '1024', 10));
  if (safeBody.max_tokens !== undefined) {
    safeBody.max_tokens = Math.min(maxTokens, Math.max(1, Number(safeBody.max_tokens) || 1));
  } else {
    safeBody.max_tokens = Math.min(512, maxTokens);
  }
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(safeBody), signal });
}

export function clearQwenTimer(timer) {
  if (timer) clearTimeout(timer);
}

export function makeAbortTimer() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { controller, timer };
}
