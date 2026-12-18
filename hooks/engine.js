'use strict';
/**
 * Scheduled every minute (hooks-update/engine.json). The rzero pattern: the first invocation
 * starts a module-level Engine singleton in the background and returns at once; later
 * invocations act as a watchdog and restart a dead engine. The hook runtime process (and this
 * module's state) survives scheduled re-invocations, so the engine keeps running between them.
 * Never awaits anything slow: invokeTimeout is 1 minute.
 */
const path = require('path');

const APP_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 47071;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/** @type {{engine: any, starting: Promise<any>|null, stopping: Promise<any>|null, lastError: string|null, lastStart: number, restarts: number, failures: number, configKey: string|null}} */
const state = {
  engine: null,
  starting: null,
  stopping: null,
  lastError: null,
  lastStart: 0,
  restarts: 0,
  failures: 0,
  configKey: null,
};

let handlersInstalled = false;

/** @param {string} level */
function makeLog(level) {
  const min = LEVELS[level] || LEVELS.info;
  const out = (lvl) => (msg, fields) => {
    if (LEVELS[lvl] < min) return;
    const line = `[mqtt-bridge] ${lvl.toUpperCase()} ${msg}${fields && Object.keys(fields).length ? ' ' + safeJson(fields) : ''}`;
    // eslint-disable-next-line no-console
    (lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : console.log)(line);
  };
  return { debug: out('debug'), info: out('info'), warn: out('warn'), error: out('error') };
}

/** @param {any} v */
function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function installProcessHandlers(log) {
  if (handlersInstalled) return;
  handlersInstalled = true;
  // A stray rejection in a connection or behavior must not take the engine down.
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: e && e.message ? e.message : String(e) }));
}

/**
 * @param {any} sdk @param {any} config
 */
async function startEngine(sdk, config) {
  const log = makeLog(config.logLevel || 'info');
  installProcessHandlers(log);
  const { Engine } = require('../lib/engine');
  const nf = require('../lib/nf').create({ http: sdk.http, log });
  const port = Number(config.adminPort) || Number(process.env.MQTT_BRIDGE_PORT) || DEFAULT_PORT;
  const { siteInfo } = require('../lib/engine/site');
  const engine = new Engine({ nf, log, root: APP_ROOT, port, site: siteInfo(config) });
  state.lastStart = Date.now();
  await engine.start();
  return engine;
}

function summary(extra) {
  const e = state.engine;
  const h = e ? e.health() : null;
  return Object.assign({
    running: !!(h && h.ok),
    starting: !!state.starting,
    port: h ? h.port : null,
    integrations: h ? h.integrations : 0,
    failed: h ? h.failed : 0,
    restarts: state.restarts,
    lastError: state.lastError,
  }, extra || {});
}

/** @param {any} result */
function ok(result) {
  return { result: 'success', message: JSON.stringify(result) };
}

function kick(sdk, config) {
  state.starting = startEngine(sdk, config)
    .then((engine) => {
      state.engine = engine;
      state.lastError = null;
      state.failures = 0;
    })
    .catch((e) => {
      state.engine = null;
      state.failures++;
      state.lastError = e && e.message ? e.message : String(e);
      // eslint-disable-next-line no-console
      console.error(`[mqtt-bridge] ERROR engine start failed: ${state.lastError}`);
    })
    .finally(() => {
      state.starting = null;
    });
}

/**
 * @param {{sdk: any, config?: any}} params
 */
module.exports = async ({ sdk, config }) => {
  const cfg = config || {};
  const key = JSON.stringify({ port: cfg.adminPort, logLevel: cfg.logLevel, siteId: cfg.siteId, siteName: cfg.siteName });

  if (cfg.enabled === false) {
    if (state.engine && !state.stopping) {
      const e = state.engine;
      state.engine = null;
      state.stopping = e.stop().catch(() => {}).finally(() => { state.stopping = null; });
    }
    return ok(summary({ disabled: true }));
  }
  if (state.starting || state.stopping) return ok(summary());

  // Port or log level changed: restart in the background.
  if (state.engine && state.configKey !== null && state.configKey !== key) {
    const e = state.engine;
    state.engine = null;
    state.restarts++;
    state.stopping = e.stop().catch(() => {}).finally(() => { state.stopping = null; });
    state.configKey = key;
    return ok(summary({ restarting: 'config changed' }));
  }

  if (!state.engine) {
    state.configKey = key;
    kick(sdk, cfg);
    return ok(summary({ starting: true }));
  }

  const h = state.engine.health();
  if (!h.ok) {
    const e = state.engine;
    state.engine = null;
    state.restarts++;
    state.lastError = h.fatal || `engine unhealthy (${h.state})`;
    state.stopping = e.stop().catch(() => {}).finally(() => { state.stopping = null; });
    return ok(summary({ restarting: state.lastError }));
  }
  return ok(summary());
};

// For tests.
module.exports._state = state;
