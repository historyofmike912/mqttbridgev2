'use strict';
/**
 * Robust reader for NF server-streaming REST endpoints.
 *
 * NF puts an envoy grpc-json transcoder in front of the gRPC services. Without
 * `stream_newline_delimited` (the NF envoy configs do not set it), a server
 * stream comes back as ONE JSON array that grows over time, pretty-printed
 * (`add_whitespace: true`): `[{...}\n,{...}\n...]`. grpc-gateway instead sends
 * NDJSON lines wrapped as `{"result": ...}` / `{"error": ...}`. This reader
 * does not care which: it scans the byte stream for complete top-level JSON
 * objects (tracking strings and escapes), ignoring `[`, `,`, `]` and
 * whitespace between them, and unwraps `result` / `error` when present.
 */

class JsonObjectSplitter {
  constructor() {
    this.buf = '';
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.start = -1;
    this.pos = 0;
  }

  /**
   * Feed a chunk; returns parsed top-level objects completed by it.
   * @param {string|Buffer} chunk
   * @returns {any[]}
   */
  push(chunk) {
    this.buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const out = [];
    const s = this.buf;
    let i = this.pos;
    for (; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (c === 92 /* \ */) this.esc = true;
        else if (c === 34 /* " */) this.inStr = false;
        continue;
      }
      if (c === 34) { if (this.depth > 0) this.inStr = true; continue; }
      if (c === 123 /* { */) {
        if (this.depth === 0) this.start = i;
        this.depth++;
      } else if (c === 125 /* } */) {
        if (this.depth === 0) continue; // stray
        this.depth--;
        if (this.depth === 0 && this.start >= 0) {
          const text = s.slice(this.start, i + 1);
          try { out.push(JSON.parse(text)); } catch (e) { out.push({ __parseError: e.message, text }); }
          this.start = -1;
        }
      }
    }
    if (this.depth === 0) {
      this.buf = '';
      this.pos = 0;
    } else {
      // keep only the partial object
      this.buf = s.slice(this.start);
      this.pos = this.buf.length;
      this.start = 0;
    }
    return out;
  }
}

/** Unwrap a grpc-gateway frame. Returns {result} or {error}. */
function unwrapFrame(obj) {
  if (obj && typeof obj === 'object') {
    if (obj.__parseError) return { error: { message: `stream parse error: ${obj.__parseError}` } };
    const keys = Object.keys(obj);
    if (keys.length === 1 && keys[0] === 'result') return { result: obj.result };
    if (obj.error && typeof obj.error === 'object' && keys.length <= 2 && (obj.error.code !== undefined || obj.error.message !== undefined)) {
      return { error: obj.error };
    }
    // envoy-style gRPC error body in-stream
    if (keys.length <= 3 && obj.code !== undefined && obj.message !== undefined && obj.details !== undefined) return { error: obj };
  }
  return { result: obj };
}

/**
 * Open a long-lived stream with automatic resume and backoff.
 *
 * @param {object} o
 * @param {object} o.http axios-like instance
 * @param {string} o.path
 * @param {() => object} o.params called before each (re)connect, so the caller can add the resume cursor
 * @param {(result: object) => void} o.onMessage
 * @param {(err: Error) => void} [o.onError]
 * @param {(state: string) => void} [o.onState] 'connecting'|'open'|'backoff'|'stopped'
 * @param {object} [o.log]
 * @param {object} [o.clock]
 * @param {number} [o.initialDelayMs=500]
 * @param {number} [o.maxDelayMs=30000]
 * @param {number} [o.idleTimeoutMs=0] reconnect if no bytes for this long (0 = never)
 * @returns {{stop(): void, stats(): object}}
 */
function openStream(o) {
  const clock = o.clock || defaultClock;
  const log = o.log || nullLog;
  const initialDelay = o.initialDelayMs ?? 500;
  const maxDelay = o.maxDelayMs ?? 30000;
  let stopped = false;
  let delay = initialDelay;
  let timer = null;
  let idleTimer = null;
  let controller = null;
  let current = null;
  const st = { connects: 0, messages: 0, errors: 0, lastError: null, state: 'idle', lastMessageAt: null };

  const setState = (s) => { st.state = s; if (o.onState) try { o.onState(s); } catch (_) { /* ignore */ } };

  /**
   * @param {string} reason
   * @param {boolean} [immediate] envoy ends every stream after ~15 s (504 when
   *   idle, an abort when active): that is routine, so resume at once.
   */
  function scheduleReconnect(reason, immediate) {
    if (stopped) return;
    cleanup();
    if (immediate) {
      setState('connecting');
      timer = clock.setTimeout(connect, 0);
      return;
    }
    setState('backoff');
    const jitter = delay * (0.5 + Math.random() * 0.5);
    log.debug('nf stream reconnect scheduled', { path: o.path, inMs: Math.round(jitter), reason });
    timer = clock.setTimeout(connect, jitter);
    delay = Math.min(maxDelay, delay * 2);
  }

  function cleanup() {
    if (idleTimer) { clock.clearTimeout(idleTimer); idleTimer = null; }
    if (controller) { try { controller.abort(); } catch (_) { /* ignore */ } controller = null; }
    if (current && typeof current.destroy === 'function') { try { current.destroy(); } catch (_) { /* ignore */ } }
    current = null;
  }

  function armIdle() {
    if (!o.idleTimeoutMs) return;
    if (idleTimer) clock.clearTimeout(idleTimer);
    idleTimer = clock.setTimeout(() => scheduleReconnect('idle timeout'), o.idleTimeoutMs);
  }

  async function connect() {
    timer = null;
    if (stopped) return;
    setState('connecting');
    st.connects++;
    controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let res;
    try {
      res = await o.http.get(o.path, {
        params: o.params(),
        paramsSerializer: serializeParams,
        responseType: 'stream',
        timeout: 0,
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      if (stopped) return;
      const status = err && (err.status ?? (err.response && err.response.status));
      if (status === 504) {
        // envoy's stream timeout with no message yet: an idle stream, not an error
        st.idleTimeouts = (st.idleTimeouts || 0) + 1;
        scheduleReconnect('idle (504)', true);
        return;
      }
      st.errors++;
      st.lastError = errMessage(err);
      if (o.onError) o.onError(err);
      log.warn('nf stream connect failed', { path: o.path, error: st.lastError });
      scheduleReconnect('connect failed');
      return;
    }
    if (stopped) { try { res.data && res.data.destroy && res.data.destroy(); } catch (_) { /* ignore */ } return; }
    const body = res.data;
    current = body;
    setState('open');
    armIdle();
    const splitter = new JsonObjectSplitter();
    let ended = false;
    let gotMessage = false;
    const end = (reason, err) => {
      if (ended) return;
      ended = true;
      // A stream that delivered messages and was then cut (envoy's 15 s limit)
      // resumes immediately from the last version; anything else backs off.
      if (gotMessage) { if (!stopped) scheduleReconnect(reason, true); return; }
      if (err) {
        st.errors++;
        st.lastError = errMessage(err);
        if (o.onError) o.onError(err);
      }
      if (!stopped) scheduleReconnect(reason);
    };
    if (!body || typeof body.on !== 'function') {
      // non-streaming adapter (or a test double returning parsed data)
      const items = Array.isArray(body) ? body : body ? [body] : [];
      for (const it of items) deliver(unwrapFrame(it));
      end('response ended');
      return;
    }
    body.on('data', (chunk) => {
      armIdle();
      let frames;
      try { frames = splitter.push(chunk); } catch (e) { end('parse error', e); return; }
      for (const f of frames) {
        const fr = unwrapFrame(f);
        if (fr.error) {
          const e = new Error(`nf stream error: ${fr.error.message || JSON.stringify(fr.error)}`);
          e.code = 'E_NF_STREAM';
          e.grpcCode = fr.error.code;
          st.errors++;
          st.lastError = e.message;
          if (o.onError) o.onError(e);
          continue;
        }
        gotMessage = true;
        deliver(fr);
      }
    });
    body.on('end', () => end('stream ended'));
    body.on('close', () => end('stream closed'));
    body.on('error', (err) => end('stream error', stopped ? null : err));
  }

  function deliver(fr) {
    if (fr.error) return;
    st.messages++;
    st.lastMessageAt = clock.now();
    delay = initialDelay; // healthy stream: reset backoff
    try { o.onMessage(fr.result); } catch (e) { log.error('nf stream handler threw', { path: o.path, error: e.message }); }
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (timer) { clock.clearTimeout(timer); timer = null; }
      cleanup();
      setState('stopped');
    },
    stats() { return { ...st }; },
  };
}

/** Repeated params as `a=1&a=2` (grpc transcoders do not accept `a[]=`). */
function serializeParams(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    const vals = Array.isArray(v) ? v : [v];
    for (const x of vals) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(x))}`);
  }
  return parts.join('&');
}

function errMessage(err) {
  if (!err) return 'unknown error';
  return err.message || String(err);
}

const defaultClock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (f, ms) => setInterval(f, ms),
  clearInterval: (t) => clearInterval(t),
};
const nullLog = { debug() {}, info() {}, warn() {}, error() {} };

module.exports = { JsonObjectSplitter, unwrapFrame, openStream, serializeParams, defaultClock, nullLog };
