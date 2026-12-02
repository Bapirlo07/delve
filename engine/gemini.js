// Minimal Gemini API client for background jobs only (never in the browser, never during a game).
// Plain fetch against the REST API, so no SDK dependency. The API key comes from the caller,
// which reads it from a server-side secret.

export const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GeminiError';
    this.code = code;
    this.details = details;
  }
}

// Reads a failed response once: the wait the API asks for (the Retry-After header, or
// RetryInfo.retryDelay such as "30s" in the error body, capped at two minutes) and Google's own
// error message, so logs say why a call failed.
async function failureOf(res) {
  let delay = null;
  const header = Number(res.headers?.get?.('retry-after'));
  if (header > 0) delay = Math.min(120_000, header * 1000);
  let message = '';
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      message = [body?.error?.status, body?.error?.message].filter(Boolean).join(': ');
      const info = (body?.error?.details || []).find(d => String(d['@type'] || '').endsWith('RetryInfo'));
      const secs = parseFloat(String(info?.retryDelay || ''));
      if (delay == null && secs > 0) delay = Math.min(120_000, Math.ceil(secs * 1000));
    } catch {
      message = text.trim();
    }
  } catch { /* no body */ }
  return { delay, message: redact(message).replace(/\s+/g, ' ').slice(0, 300) };
}

// Action logs on a public repository are public: strip Google Cloud project identifiers and long
// numeric ids from error text before it is logged.
export function redact(text) {
  return String(text)
    .replace(/projects\/[A-Za-z0-9_-]+/g, 'projects/…')
    .replace(/\b\d{6,}\b/g, '…')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '…');
}

export function createGemini({
  apiKey,
  model = null,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 120_000,
  maxRetries = 3,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  log = () => {},
} = {}) {
  if (!apiKey) throw new GeminiError('no_key', 'No Gemini API key configured');
  let chosen = model ? model.replace(/^models\//, '') : null;

  async function call(url, init) {
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let retry = null;
      let status = null;
      let retryAfterMs = null;
      try {
        const res = await fetchImpl(url, { ...init, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, ...(init?.headers || {}) }, signal: ctrl.signal });
        if (res.status === 429 || res.status >= 500) {
          const f = await failureOf(res);
          status = res.status;
          retry = `HTTP ${res.status}${f.message ? ` (${f.message})` : ''}`;
          retryAfterMs = f.delay;
        } else if (!res.ok) {
          const f = await failureOf(res);
          const code = res.status === 400 ? 'bad_request' : res.status === 404 ? 'not_found' : 'http';
          throw new GeminiError(code, `Gemini HTTP ${res.status}${f.message ? `: ${f.message}` : ''}`, { status: res.status });
        } else {
          return await res.json();
        }
      } catch (e) {
        if (e instanceof GeminiError) throw e;
        retry = ctrl.signal.aborted ? 'timed out' : `network error (${e.message})`;
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= maxRetries) throw new GeminiError('unavailable', `Gemini unavailable after ${attempt + 1} tries: ${retry}`);
      // Rate limits are per minute, so 429s wait longer; a delay the API asks for wins.
      const wait = retryAfterMs ?? (status === 429 ? Math.min(90_000, 15_000 * 2 ** attempt) : Math.min(60_000, 2000 * 2 ** attempt));
      log(`${retry}, retrying in ${wait} ms`);
      await sleep(wait);
    }
  }

  // Stable Flash models, newest first, unless one is pinned. The first is used; if it stays
  // unavailable, generateJson moves on to the next ones.
  let candidates = chosen ? [chosen] : null;
  async function modelList() {
    if (candidates) return candidates;
    const data = await call(`${GEMINI_API}/models?pageSize=200`, { method: 'GET' });
    const ok = (data.models || []).filter(m =>
      (m.supportedGenerationMethods || []).includes('generateContent') &&
      /gemini-[\d.]+-flash/.test(m.name) && !/(lite|image|tts|live|audio|embed|preview|exp|thinking)/.test(m.name));
    const ver = m => Number((m.name.match(/gemini-([\d.]+)/) || [0, '0'])[1].split('.').slice(0, 2).join('.')) || 0;
    ok.sort((a, b) => ver(b) - ver(a));
    if (!ok.length) throw new GeminiError('no_model', 'No suitable Gemini model found; set a model explicitly');
    candidates = ok.map(m => m.name.replace(/^models\//, '')).slice(0, 3);
    log(`models available: ${candidates.join(', ')}`);
    return candidates;
  }
  async function pickModel() { return (await modelList())[0]; }

  // Asks for JSON matching `schema`; returns the parsed object. If the API refuses the schema
  // feature, retries once without it (the caller validates the result either way).
  async function generateJson(prompt, schema, { temperature = 1 } = {}) {
    const models = await modelList();
    let lastError;
    for (const [i, m] of models.entries()) {
      log(`using model ${m}${chosen ? ' (pinned)' : ''}`);
      try {
        const result = await generateWith(m, prompt, schema, temperature);
        // Remember a model that worked after a fallback, so later batches in this run start with it.
        if (i > 0) candidates = [m, ...models.filter(x => x !== m)];
        return result;
      } catch (e) {
        lastError = e;
        // Only an automatically chosen model is swapped, and only when the model itself is the
        // problem (unavailable or unknown); bad output or a bad request would fail on any model.
        if (chosen || !['unavailable', 'not_found'].includes(e.code) || i === models.length - 1) throw e;
        log(`${m} failed (${e.message}); trying ${models[i + 1]}`);
      }
    }
    throw lastError;
  }

  async function generateWith(m, prompt, schema, temperature) {
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, temperature },
    };
    const url = `${GEMINI_API}/models/${m}:generateContent`;
    let data;
    try {
      data = await call(url, { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      // Only a refusal of the schema itself is retried without it; any other bad request is
      // reported as it is.
      if (e.code !== 'bad_request' || !/schema|responseJsonSchema|response_json_schema/i.test(e.message)) throw e;
      log(`schema output refused (${e.message}); retrying without it`);
      delete body.generationConfig.responseJsonSchema;
      data = await call(url, { method: 'POST', body: JSON.stringify(body) });
    }
    const cand = data.candidates?.[0];
    if (!cand) throw new GeminiError('empty', `Gemini returned no answer${data.promptFeedback?.blockReason ? ` (blocked: ${data.promptFeedback.blockReason})` : ''}`);
    const text = (cand.content?.parts || []).map(p => p.text || '').join('');
    try {
      return { model: m, json: JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) };
    } catch {
      throw new GeminiError('bad_json', 'Gemini did not return valid JSON', { sample: text.slice(0, 200) });
    }
  }

  return { generateJson, pickModel };
}
