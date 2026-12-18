// App shell: header, tabs, hash routing, shared data cache, unsaved-changes guard.

import * as api from './api.mjs';
import * as store from './store.mjs';
import { h, mount, icon, logoMark, toast, confirmDialog, badge, button, errorBox } from './ui.mjs';
import { stateLevel, normaliseStatus } from './lib/status.mjs';

import * as connectionsPage from './pages/connections.mjs';
import * as integrationsPage from './pages/integrations.mjs';
import * as protocolsPage from './pages/protocols.mjs';
import * as editorPage from './pages/editor.mjs';
import * as previewPage from './pages/preview.mjs';
import * as statusPage from './pages/status.mjs';

const PAGES = [
  { id: 'connections', label: 'Connections', icon: 'plug', mod: connectionsPage },
  { id: 'integrations', label: 'Integrations', icon: 'link', mod: integrationsPage },
  { id: 'protocols', label: 'Protocols', icon: 'file', mod: protocolsPage },
  { id: 'editor', label: 'Editor', icon: 'code', mod: editorPage },
  { id: 'preview', label: 'Preview', icon: 'eye', mod: previewPage },
  { id: 'status', label: 'Status', icon: 'activity', mod: statusPage },
];

// ---------------------------------------------------------------- shared data cache

function memo(loader, ttl = 10_000) {
  let value = null;
  let at = 0;
  let inflight = null;
  const get = async ({ fresh = false } = {}) => {
    if (!fresh && value && Date.now() - at < ttl) return value;
    if (inflight) return inflight;
    inflight = loader().then((v) => { value = v; at = Date.now(); return v; }).finally(() => { inflight = null; });
    return inflight;
  };
  get.invalidate = () => { value = null; at = 0; };
  get.peek = () => value;
  return get;
}

const data = {
  connections: memo(store.loadConnections),
  integrations: memo(store.loadIntegrations),
  protocols: memo(store.listProtocols, 30_000),
  schema: memo(store.loadProfileSchema, 300_000),
  secrets: memo(store.listSecrets, 5_000),
  status: memo(async () => normaliseStatus(await api.admin('status', {}, { timeoutMs: 20_000 })), 2_000),
};

// ---------------------------------------------------------------- shell

let current = null; // {page, instance}
const root = document.getElementById('app');
let tabsEl;
let pageEl;
let engineBadge;

const ctx = {
  api,
  store,
  data,
  toast,
  navigate(page, ...params) {
    const hash = '#/' + [page, ...params.filter((p) => p !== undefined && p !== null)].map(encodeURIComponent).join('/');
    if (location.hash === hash) route();
    else location.hash = hash;
  },
  /** Ask before discarding unsaved changes. */
  async confirmDiscard() {
    return confirmDialog({ title: 'Discard unsaved changes?', message: 'You have unsaved changes on this page. Leaving will discard them.', confirmLabel: 'Discard', danger: true });
  },
  /** Ask the engine to reload config after a save. */
  async reloadEngine({ quiet = false } = {}) {
    try {
      const r = await api.admin('reload', {}, { timeoutMs: 30_000 });
      if (!quiet) toast('Engine reloaded', 'success');
      data.status.invalidate();
      return r;
    } catch (e) {
      toast(`Saved, but engine reload failed: ${e.message}`, 'error');
      return null;
    }
  },
  setEngineState(state, title) {
    if (!engineBadge) return;
    engineBadge.replaceWith(engineBadge = badge(state, stateLevel(state), title));
  },
};

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const page = PAGES.find((p) => p.id === parts[0]) || PAGES[0];
  return { page, params: parts.slice(1) };
}

let lastHash = location.hash;
let routing = false;
async function route() {
  if (routing) return;
  const { page, params } = parseHash();
  if (current && current.page.id === page.id && current.instance.setParams) {
    lastHash = location.hash;
    current.instance.setParams(params);
    renderTabs(page.id);
    return;
  }
  if (current && current.instance.isDirty && current.instance.isDirty()) {
    routing = true;
    const ok = await ctx.confirmDiscard();
    routing = false;
    if (!ok) { history.replaceState(null, '', lastHash || '#/' + current.page.id); return; }
  }
  if (current) { try { current.instance.unmount?.(); } catch (e) { console.error(e); } }
  lastHash = location.hash;
  renderTabs(page.id);
  mount(pageEl);
  const instance = page.mod.create(ctx);
  current = { page, instance };
  try {
    await instance.mount(pageEl, params);
  } catch (e) {
    console.error(e);
    mount(pageEl, errorBox(`Failed to load ${page.label}: ${e.message}`));
  }
}

function renderTabs(activeId) {
  mount(tabsEl, PAGES.map((p) => h('a', {
    href: `#/${p.id}`, class: `tab ${p.id === activeId ? 'is-active' : ''}`, 'aria-current': p.id === activeId ? 'page' : undefined,
  }, icon(p.icon, 'w-4 h-4'), h('span', null, p.label))));
}

async function refreshEngineBadge() {
  try {
    const s = await data.status();
    const conns = s.connections;
    const bad = conns.filter((c) => stateLevel(c.state) === 'error').length;
    const up = conns.filter((c) => stateLevel(c.state) === 'ok').length;
    if (!conns.length) ctx.setEngineState(s.engine?.state || 'running', 'Engine is running; no connections');
    else ctx.setEngineState(bad ? `${bad} connection error${bad > 1 ? 's' : ''}` : `${up}/${conns.length} connected`, 'MQTT connections');
    if (bad) engineBadge.className = 'badge badge-error';
    else if (up < conns.length) engineBadge.className = 'badge badge-warn';
    else engineBadge.className = 'badge badge-ok';
  } catch (e) {
    ctx.setEngineState('engine unreachable', e.message);
    engineBadge.className = 'badge badge-error';
  }
}

function boot() {
  if (!api.config.applicationId) {
    mount(root, h('div', { class: 'p-6' }, errorBox('This page must be opened from the NF console (missing ?applicationId=…).')));
    return;
  }
  engineBadge = badge('checking…', 'muted');
  tabsEl = h('nav', { class: 'tabs', 'aria-label': 'Sections' });
  pageEl = h('main', { class: 'page' });
  mount(root,
    h('header', { class: 'app-header' },
      h('div', { class: 'flex items-center gap-3 min-w-0' },
        logoMark('w-8 h-8'),
        h('div', { class: 'min-w-0' },
          h('div', { class: 'text-[15px] font-semibold text-primary-dark-purple leading-tight' }, 'MQTT Bridge'),
          h('div', { class: 'text-xs text-slate-500 leading-tight truncate' }, 'Sparkplug B · UDMI · custom protocols'))),
      h('div', { class: 'flex items-center gap-2' },
        engineBadge,
        button('', { variant: 'ghost', size: 'sm', iconName: 'refresh', title: 'Refresh engine status', onClick: () => { data.status.invalidate(); refreshEngineBadge(); } }))),
    tabsEl,
    pageEl);
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', (e) => {
    if (current?.instance.isDirty?.()) { e.preventDefault(); e.returnValue = ''; }
  });
  route();
  refreshEngineBadge();
  setInterval(() => { if (document.visibilityState === 'visible') refreshEngineBadge(); }, 30_000);
}

boot();
