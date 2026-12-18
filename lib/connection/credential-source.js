'use strict';
/**
 * Credential sources. MqttConnection calls `await source.next()` before every
 * connect attempt and applies the result to client.options. A source caches
 * its credentials and only regenerates them when they are due for refresh,
 * when `force` is set (e.g. after an auth failure), or when they have no
 * expiry and `alwaysRegenerate` is set (re-read rotated secret files).
 *
 * @typedef {object} Credentials
 * @property {string} [username]
 * @property {string|Buffer} [password]
 * @property {Buffer} [authenticationData]   MQTT 5 CONNECT authenticationData
 * @property {string} [wsUrl]                full ws(s) URL (SigV4 presigned)
 * @property {number|null} [expiresAt]       ms
 * @property {number} [issuedAt]             ms (filled in by the source)
 *
 * @typedef {object} CredentialSource
 * @property {string} kind
 * @property {(o?: {force?: boolean, reason?: string}) => Promise<Credentials>} next
 * @property {() => number|null} refreshAt   ms at which a proactive refresh is due, or null
 * @property {() => number|null} expiresAt
 * @property {(clock: any) => void} [start]  start background work (optional)
 * @property {() => void} [stop]
 */
const { defaultClock } = require('./util');

/**
 * @param {object} o
 * @param {string} o.kind
 * @param {(now: number) => Promise<Credentials>|Credentials} o.generate
 * @param {any} [o.clock]
 * @param {number} [o.refreshRatio]  default 0.8
 * @param {number} [o.minLeadMs]     refresh at least this long before expiry (default 30 s)
 * @param {boolean} [o.alwaysRegenerate]  regenerate on every next() (cheap sources that re-read secrets)
 * @param {{intervalMs: number, run: () => Promise<void>}} [o.background]
 * @returns {CredentialSource}
 */
function refreshingSource({ kind, generate, clock = defaultClock, refreshRatio = 0.8, minLeadMs = 30000, alwaysRegenerate = false, background }) {
  /** @type {Credentials|null} */
  let cached = null;
  let timer = null;
  let clk = clock;

  function refreshAt() {
    if (!cached || cached.expiresAt == null) return null;
    const life = cached.expiresAt - cached.issuedAt;
    const byRatio = cached.issuedAt + life * refreshRatio;
    const byLead = cached.expiresAt - Math.min(minLeadMs, life / 2);
    return Math.min(byRatio, byLead);
  }

  return {
    kind,
    async next(opts = {}) {
      const now = clk.now();
      const due = refreshAt();
      if (cached && !opts.force && !alwaysRegenerate && (due == null || now < due)) return cached;
      const c = await generate(now);
      cached = { ...c, issuedAt: now, expiresAt: c.expiresAt ?? null };
      return cached;
    },
    refreshAt,
    expiresAt: () => (cached ? cached.expiresAt : null),
    current: () => cached,
    invalidate() {
      cached = null;
    },
    start(c) {
      if (c) clk = c;
      if (!background || timer) return;
      timer = clk.setInterval(() => {
        background.run().catch(() => {});
      }, background.intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (timer) clk.clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * Credentials that never expire (none, x509, fixed username/password).
 * @param {Credentials | (() => Promise<Credentials>)} creds  object, or a function re-run on each connect
 * @param {string} [kind]
 */
function staticSource(creds, kind = 'static') {
  const gen = typeof creds === 'function' ? creds : async () => creds;
  return refreshingSource({ kind, generate: async () => ({ ...(await gen()), expiresAt: null }), alwaysRegenerate: typeof creds === 'function' });
}

module.exports = { refreshingSource, staticSource };
