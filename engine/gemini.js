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

// The wait the API asks for: the Retry-After header, or RetryInfo.retryDelay ("30s") in the
// error body. Capped at two minutes.
async function retryDelayOf(res) {
  const header = Number(res.headers?.get?.('retry-after'));
  if (header > 0) return Math.min(120_000, header * 1000);
  try {
    const body = await res.json();
    const info = (body?.error?.details || []).find(d => String(d['@type'] || '').endsWith('RetryInfo'));
    const secs = parseFloat(String(info?.retryDelay || ''));
    if (secs > 0) return Math.min(120_000, Math.ceil(secs * 1000));
  } catch { /* no usable body */ }
  return null;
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
      let retryAfterMs = null;
      try {
        const res = await fetchImpl(url, { ...init, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, ...(init?.headers || {}) }, signal: ctrl.signal });
        if (res.status === 429 || res.status >= 500) {
          retry = `HTTP ${res.status}`;
          retryAfterMs = await retryDelayOf(res);
        } else if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new GeminiError(res.status === 400 ? 'bad_request' : 'http', `Gemini HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status });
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
      const wait = retryAfterMs ?? (retry === 'HTTP 429' ? Math.min(90_000, 15_000 * 2 ** attempt) : Math.min(60_000, 2000 * 2 ** attempt));
      log(`${retry}, retrying in ${wait} ms`);
      await sleep(wait);
    }
  }

  // Newest stable Flash model unless one is pinned.
  async function pickModel() {
    if (chosen) return chosen;
    const data = await call(`${GEMINI_API}/models?pageSize=200`, { method: 'GET' });
    const ok = (data.models || []).filter(m =>
      (m.supportedGenerationMethods || []).includes('generateContent') &&
      /gemini-[\d.]+-flash/.test(m.name) && !/(lite|image|tts|live|audio|embed|preview|exp|thinking)/.test(m.name));
    const ver = m => Number((m.name.match(/gemini-([\d.]+)/) || [0, '0'])[1].split('.').slice(0, 2).join('.')) || 0;
    ok.sort((a, b) => ver(b) - ver(a));
    if (!ok.length) throw new GeminiError('no_model', 'No suitable Gemini model found; set a model explicitly');
    chosen = ok[0].name.replace(/^models\//, '');
    return chosen;
  }

  // Asks for JSON matching `schema`; returns the parsed object. If the API refuses the schema
  // feature, retries once without it (the caller validates the result either way).
  async function generateJson(prompt, schema, { temperature = 1 } = {}) {
    const m = await pickModel();
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, temperature },
    };
    const url = `${GEMINI_API}/models/${m}:generateContent`;
    let data;
    try {
      data = await call(url, { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      if (e.code !== 'bad_request') throw e;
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
