// Connections tab: list/create/edit connection profiles, secrets, test connection.

import { h, mount, button, badge, dot, emptyState, spinner, errorBox, callout, card, toast, modal, field, confirmDialog, busy, icon } from '../ui.mjs';
import { renderFieldGroups } from '../form.mjs';
import { fieldsFromSchema, visibleFields, applyLocks, enforceLocks, getPath, setPath, validateObject } from '../lib/schema-form.mjs';
import { PROVIDERS, PROVIDER_DEFAULTS, providerLabel, providerLocks, schemaLocks, mergeLocks } from '../lib/providers.mjs';
import { slugId, isValidId, relTime, expiryStatus, fmtNumber } from '../lib/format.mjs';
import { stateLevel } from '../lib/status.mjs';
import { deepEqual } from '../lib/diff.mjs';

const HIDDEN = new Set(['id', 'provider', 'name']);
const STAGES = ['dns', 'tcp', 'tls', 'connack', 'suback', 'echo'];

export function create(ctx) {
  const s = {
    list: [], loadErrors: [], schema: null, fallback: false, fields: [], secrets: new Set(), status: null,
    selected: null, draft: null, original: null, isNew: false, pending: {}, test: null, testing: false,
  };
  let root;
  let listEl;
  let editorEl;
  let formEl;
  let formSig = '';

  const isDirty = () => !!s.draft && (s.isNew || !deepEqual(s.draft, s.original) || Object.keys(s.pending).length > 0);

  async function load({ fresh = false } = {}) {
    const [conns, schema, secrets] = await Promise.all([
      ctx.data.connections({ fresh }), ctx.data.schema(), ctx.data.secrets({ fresh }).catch(() => new Set()),
    ]);
    s.list = conns.items;
    s.loadErrors = conns.errors;
    s.schema = schema.schema;
    s.fallback = schema.fallback;
    s.fields = fieldsFromSchema(schema.schema).filter((f) => !HIDDEN.has(f.path));
    s.secrets = secrets;
    ctx.data.status().then((st) => { s.status = st; renderList(); if (s.draft) renderHeader(); }).catch(() => {});
  }

  const statusFor = (id) => s.status?.connections.find((c) => c.id === id);

  // ------------------------------------------------------------ list

  function renderList() {
    if (!listEl) return;
    mount(listEl,
      h('div', { class: 'flex items-center justify-between mb-2' },
        h('div', { class: 'section-label' }, `Connections (${s.list.length})`),
        button('New', { size: 'sm', variant: 'primary', iconName: 'plus', onClick: newConnection })),
      s.list.length === 0 && !s.isNew ? h('div', { class: 'text-sm text-slate-500 p-3' }, 'No connections yet.') : null,
      h('div', { class: 'list' },
        s.isNew ? listItem({ id: s.draft.id, name: s.draft.name || 'New connection', provider: s.draft.provider }, true, 'unsaved') : null,
        s.list.map((c) => listItem(c, !s.isNew && s.selected === c.id))),
      s.loadErrors.map((e) => errorBox(`${e.path}: ${e.message}`)));
  }

  function listItem(c, active, note) {
    const st = statusFor(c.id);
    const lvl = st ? stateLevel(st.state) : 'muted';
    return h('button', { class: `nav-item ${active ? 'is-active' : ''}`, onClick: () => select(c.id) },
      dot(note ? 'info' : lvl),
      h('div', { class: 'min-w-0 flex-1 text-left' },
        h('div', { class: 'font-medium text-sm truncate' }, c.name || c.id),
        h('div', { class: 'text-xs text-slate-500 truncate' }, providerLabel(c.provider), c.host ? ` · ${c.host}` : '')),
      note ? badge(note, 'info') : st ? h('span', { class: 'text-xs text-slate-500' }, st.state) : null);
  }

  // ------------------------------------------------------------ selection

  async function select(id) {
    if (!s.isNew && s.selected === id) return;
    if (isDirty() && !(await ctx.confirmDiscard())) return;
    ctx.navigate('connections', id);
  }

  function open(id) {
    const c = s.list.find((x) => x.id === id);
    s.isNew = false;
    s.pending = {};
    s.test = null;
    if (!c) { s.selected = null; s.draft = null; s.original = null; renderList(); renderEditor(); return; }
    s.selected = id;
    const { _file, ...clean } = c;
    s.draft = structuredClone(clean);
    s.original = structuredClone(clean);
    renderList();
    renderEditor();
  }

  async function newConnection() {
    if (isDirty() && !(await ctx.confirmDiscard())) return;
    const r = await newConnectionDialog(s.list.map((c) => c.id));
    if (!r) return;
    s.isNew = true;
    s.selected = null;
    s.pending = {};
    s.test = null;
    s.draft = { id: r.id, name: r.name, provider: r.provider, ...structuredClone(PROVIDER_DEFAULTS[r.provider] || {}) };
    s.original = null;
    renderList();
    renderEditor();
  }

  // ------------------------------------------------------------ editor

  let headerEl;
  let testEl;

  function currentLocks() {
    return mergeLocks(providerLocks(s.draft), schemaLocks(s.schema, s.draft.provider));
  }

  function computeFields() {
    const vis = visibleFields(s.fields, s.draft, s.draft.provider || 'generic');
    return applyLocks(vis, currentLocks());
  }

  function signature(fields) {
    return JSON.stringify(fields.map((f) => [f.path, f.locked ? f.lockValue ?? '∅' : 0]));
  }

  function renderEditor() {
    if (!editorEl) return;
    if (!s.draft) {
      mount(editorEl, s.list.length === 0
        ? emptyState({
          iconName: 'plug', title: 'Connect to a broker',
          body: 'A connection profile says where to connect: broker address, credentials and TLS. Integrations reference it by ID, and integrations on the same connection share one MQTT client.',
          action: button('New connection', { variant: 'primary', iconName: 'plus', onClick: newConnection }),
        })
        : emptyState({ iconName: 'plug', title: 'Select a connection', body: 'Choose a connection on the left, or create a new one.' }));
      return;
    }
    headerEl = h('div');
    formEl = h('div');
    testEl = h('div');
    const providerSel = h('select', {
      class: 'input', onChange: (e) => {
        const prov = e.target.value;
        const defs = PROVIDER_DEFAULTS[prov] || {};
        s.draft.provider = prov;
        for (const [k, v] of Object.entries(defs)) {
          if (typeof v === 'object' && !Array.isArray(v)) s.draft[k] = { ...structuredClone(v), ...(s.draft[k] || {}) };
          else if (s.draft[k] === undefined) s.draft[k] = v;
        }
        renderHeader();
        renderForm(true);
      },
    }, PROVIDERS.map((p) => h('option', { value: p.id, selected: p.id === (s.draft.provider || 'generic') }, p.label)));
    const nameInput = h('input', { class: 'input', value: s.draft.name || '', onInput: (e) => { s.draft.name = e.target.value || undefined; renderHeader(); } });
    mount(editorEl,
      headerEl,
      s.fallback ? callout('info', 'Using the built-in field list: ', h('code', { class: 'kbd' }, 'lib/connection/profile.schema.json'), ' was not found in the app.') : null,
      card('Profile', h('div', { class: 'space-y-4' },
        h('div', { class: 'form-grid' },
          field('Display name', nameInput),
          field('Provider', providerSel, { hint: (PROVIDERS.find((p) => p.id === s.draft.provider) || {}).hint }),
          field('ID', h('input', { class: 'input mono', value: s.draft.id, disabled: true }), { hint: `local/connections/${s.draft.id}.json` })),
        formEl)),
      testEl);
    renderHeader();
    renderForm(true);
    renderTest();
  }

  function renderHeader() {
    if (!headerEl) return;
    const st = statusFor(s.draft.id);
    const exp = expiryStatus(st?.credentialExpiresAt);
    const dirty = isDirty();
    mount(headerEl, h('div', { class: 'editor-head' },
      h('div', { class: 'min-w-0' },
        h('div', { class: 'flex items-center gap-2 flex-wrap' },
          h('h2', { class: 'text-lg font-semibold text-slate-900 truncate' }, s.draft.name || s.draft.id),
          badge(providerLabel(s.draft.provider), 'purple'),
          s.isNew ? badge('new', 'info') : st ? badge(st.state, stateLevel(st.state), st.reason || '') : badge('not running', 'muted', 'No integration uses this connection, or the engine is not running'),
          exp.level !== 'none' ? badge(exp.text, exp.level === 'ok' ? 'muted' : exp.level === 'warn' ? 'warn' : 'error', 'Credential expiry') : null,
          dirty ? badge('unsaved changes', 'warn') : null),
        st ? h('div', { class: 'text-xs text-slate-500 mt-1' },
          `since ${relTime(st.since)} · in ${fmtNumber(st.received)} · out ${fmtNumber(st.sent)} · errors ${fmtNumber(st.errors)}`,
          st.lastError ? h('span', { class: 'text-red-700' }, ` · ${st.lastError}`) : null) : null),
      h('div', { class: 'flex items-center gap-2 flex-wrap' },
        button(dirty ? 'Save & test' : 'Test connection', { iconName: 'beaker', onClick: (e) => runTest(e.currentTarget) }),
        !s.isNew ? button('', { variant: 'ghost', iconName: 'trash', title: 'Delete connection', onClick: remove }) : null,
        dirty && !s.isNew ? button('Revert', { variant: 'ghost', onClick: () => open(s.selected) }) : null,
        s.isNew ? button('Cancel', { variant: 'ghost', onClick: () => { s.isNew = false; s.draft = null; open(s.list[0]?.id ?? null); } }) : null,
        button('Save', { variant: 'primary', iconName: 'save', disabled: !dirty, onClick: (e) => save(e.currentTarget) }))));
  }

  function renderForm(force) {
    const fields = computeFields();
    const sig = signature(fields);
    if (!force && sig === formSig) return;
    formSig = sig;
    const scrollY = editorEl.scrollTop;
    mount(formEl, renderFieldGroups(fields, (f) => ({
      get: () => getPath(s.draft, f.path),
      set: (v) => { setPath(s.draft, f.path, v); renderHeader(); renderForm(false); },
      secret: f.type === 'secret' ? {
        isSet: !!getPath(s.draft, f.path)?.secretRef && s.secrets.has(getPath(s.draft, f.path).secretRef),
        pending: s.pending[f.path],
        onChange: (v) => { if (v === undefined) delete s.pending[f.path]; else s.pending[f.path] = v; renderHeader(); renderForm(true); },
      } : undefined,
    })));
    editorEl.scrollTop = scrollY;
  }

  function renderTest() {
    if (!testEl) return;
    if (!s.test && !s.testing) { mount(testEl); return; }
    const t = s.test || {};
    const stages = t.stages || [];
    const byStage = new Map(stages.map((x) => [x.stage, x]));
    const order = [...STAGES, ...stages.map((x) => x.stage).filter((x) => !STAGES.includes(x))];
    const firstFail = stages.find((x) => !x.ok);
    mount(testEl, card('Connection test', h('div', { class: 'space-y-3' },
      s.testing ? spinner('Running staged diagnostics…') : null,
      !s.testing && t.error ? errorBox(t.error) : null,
      !s.testing && stages.length ? h('ol', { class: 'stages' }, order.map((name) => {
        const st = byStage.get(name);
        const reached = !!st;
        const lvl = !reached ? 'muted' : st.skipped ? 'muted' : st.ok ? 'ok' : 'error';
        return h('li', { class: `stage stage-${lvl}` },
          h('span', { class: 'stage-icon' }, icon(!reached || st.skipped ? 'chevron' : st.ok ? 'check' : 'x', 'w-3.5 h-3.5')),
          h('div', { class: 'min-w-0 flex-1' },
            h('div', { class: 'flex items-center gap-2' }, h('span', { class: 'font-medium uppercase text-xs tracking-wide' }, name),
              st?.ms !== undefined ? h('span', { class: 'text-xs text-slate-500' }, `${st.ms} ms`) : null,
              !reached ? h('span', { class: 'text-xs text-slate-400' }, 'not reached') : st.skipped ? h('span', { class: 'text-xs text-slate-400' }, 'skipped') : null),
            st?.detail ? h('div', { class: 'text-xs text-slate-600 break-words mono' }, typeof st.detail === 'string' ? st.detail : JSON.stringify(st.detail)) : null));
      })) : null,
      !s.testing && stages.length ? (t.ok
        ? callout('success', 'All stages passed.')
        : callout('error', `Failed at ${firstFail ? firstFail.stage.toUpperCase() : 'an unknown stage'}`, firstFail?.detail ? `: ${firstFail.detail}` : '')) : null),
    { subtitle: 'DNS → TCP → TLS → CONNACK → SUBACK → publish echo', actions: !s.testing ? button('', { variant: 'ghost', size: 'sm', iconName: 'x', title: 'Hide', onClick: () => { s.test = null; renderTest(); } }) : null }));
  }

  // ------------------------------------------------------------ actions

  function validate() {
    const fields = computeFields();
    const errs = validateObject(fields.filter((f) => !f.locked), s.draft, s.pending);
    if (!isValidId(s.draft.id)) errs.unshift({ path: 'id', message: 'ID must be lowercase letters, digits, - or _' });
    return errs;
  }

  async function save(btn) {
    const errs = validate();
    if (errs.length) {
      toast(h('div', null, h('div', { class: 'font-medium' }, 'Fix these before saving:'), h('ul', { class: 'list-disc pl-4' }, errs.slice(0, 6).map((e) => h('li', null, e.message)))), 'error');
      return false;
    }
    return busy(btn, async () => {
      try {
        const out = structuredClone(s.draft);
        enforceLocks(out, currentLocks().filter((l) => l.value !== undefined));
        const saved = await ctx.store.saveConnection(out, s.pending);
        ctx.data.connections.invalidate();
        ctx.data.secrets.invalidate();
        toast(`Saved ${saved.id}`, 'success');
        s.pending = {};
        s.isNew = false;
        await load({ fresh: true });
        if (s.selected !== saved.id) { s.selected = saved.id; history.replaceState(null, '', `#/connections/${encodeURIComponent(saved.id)}`); }
        open(saved.id);
        ctx.reloadEngine({ quiet: true });
        return true;
      } catch (e) {
        toast(`Save failed: ${e.message}`, 'error');
        return false;
      }
    });
  }

  async function runTest(btn) {
    if (isDirty()) {
      const ok = await save(btn);
      if (!ok) return;
    }
    s.testing = true;
    s.test = null;
    renderTest();
    try {
      const r = await ctx.api.admin('test-connection', { connection: s.draft.id }, { timeoutMs: 60_000 });
      s.test = r && typeof r === 'object' ? r : { error: String(r) };
    } catch (e) {
      s.test = { error: e.message };
    }
    s.testing = false;
    renderTest();
  }

  async function remove() {
    const ints = (await ctx.data.integrations()).items.filter((i) => i.connection === s.draft.id);
    const ok = await confirmDialog({
      title: `Delete connection ${s.draft.id}?`,
      message: h('div', { class: 'space-y-2' },
        h('p', null, 'The profile and its stored secrets will be deleted.'),
        ints.length ? callout('warn', `Used by ${ints.length} integration(s): ${ints.map((i) => i.name || i.id).join(', ')}. They will stop until you pick another connection.`) : null),
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await ctx.store.deleteConnection(s.draft.id);
      toast(`Deleted ${s.draft.id}`, 'success');
      ctx.data.connections.invalidate();
      s.draft = null;
      s.original = null;
      await load({ fresh: true });
      ctx.navigate('connections');
      ctx.reloadEngine({ quiet: true });
    } catch (e) {
      toast(`Delete failed: ${e.message}`, 'error');
    }
  }

  return {
    isDirty,
    async mount(el, params) {
      root = el;
      mount(root, spinner());
      await load();
      listEl = h('aside', { class: 'master' });
      editorEl = h('div', { class: 'detail' });
      mount(root, h('div', { class: 'master-detail' }, listEl, editorEl));
      renderList();
      if (params[0]) open(params[0]);
      else if (s.list.length) open(s.list[0].id);
      else renderEditor();
    },
    setParams(params) {
      if (params[0] && params[0] !== s.selected) open(params[0]);
      else if (!params[0] && !s.isNew && s.list.length) open(s.list[0].id);
    },
    unmount() {},
  };
}

function newConnectionDialog(existing) {
  let name;
  let id;
  let err;
  let provider = 'generic';
  let idTouched = false;
  const grid = h('div', { class: 'provider-grid' });
  const renderGrid = () => mount(grid, PROVIDERS.map((p) => h('button', {
    type: 'button', class: `provider-card ${p.id === provider ? 'is-active' : ''}`,
    onClick: () => { provider = p.id; renderGrid(); },
  }, h('div', { class: 'font-medium text-sm' }, p.label), h('div', { class: 'text-xs text-slate-500' }, p.hint))));
  renderGrid();
  return modal({
    title: 'New connection',
    wide: true,
    body: h('div', { class: 'space-y-4' },
      h('div', { class: 'form-grid' },
        field('Display name', name = h('input', { class: 'input', placeholder: 'EMQX production', onInput: () => { if (!idTouched) id.value = slugId(name.value); } })),
        field('ID', id = h('input', { class: 'input mono', placeholder: 'emqx-prod', onInput: () => { idTouched = true; } }), { hint: 'Lowercase; used as the file name and referenced by integrations' })),
      h('div', null, h('div', { class: 'section-label mb-2' }, 'Provider'), grid),
      err = h('div', { class: 'field-error' })),
    actions: (close) => [
      button('Cancel', { onClick: () => close(undefined) }),
      button('Create', {
        variant: 'primary',
        onClick: () => {
          const v = id.value.trim();
          if (!isValidId(v)) { err.textContent = 'ID must start with a letter or digit and use only a-z, 0-9, - and _'; return; }
          if (existing.includes(v)) { err.textContent = `A connection "${v}" already exists`; return; }
          close({ id: v, name: name.value.trim() || v, provider });
        },
      }),
    ],
  });
}
