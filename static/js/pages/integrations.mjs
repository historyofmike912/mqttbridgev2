// Integrations tab: protocol/role/connection, parameters, point selection, write policy,
// mapping editor (assets + point templates, CSV), pinned names.

import { h, mount, button, badge, dot, emptyState, spinner, errorBox, callout, card, toast, modal, field, confirmDialog, promptDialog, busy, icon, toggle, download, pickFile, pickFiles, pre } from '../ui.mjs';
import { renderField, renderFieldGroups } from '../form.mjs';
import { fieldsFromParameters, visibleFields } from '../lib/schema-form.mjs';
import { WRITE_POLICY_FIELDS, QUERY_HELP, DEFAULT_SELECT, newIntegration, validateIntegration, protocolRoles, roleHasInbound, pinnedRows } from '../lib/integration.mjs';
import { checkConstraints, providerLabel } from '../lib/providers.mjs';
import { mappingColumns, mappingToCsv, csvToMapping, parseCell, guessMappingKind } from '../lib/mapping-csv.mjs';
import { slugId, isValidId, relTime, fmtNumber } from '../lib/format.mjs';
import { stateLevel } from '../lib/status.mjs';
import { deepEqual } from '../lib/diff.mjs';
import { highlightJson } from '../lib/yaml-highlight.mjs';

const SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'select', label: 'Point selection' },
  { id: 'writes', label: 'Write policy' },
  { id: 'mapping', label: 'Mapping' },
  { id: 'pinned', label: 'Pinned names' },
];

export function create(ctx) {
  const s = {
    list: [], loadErrors: [], protocols: [], protocolsError: null, connections: [], status: null,
    selected: null, draft: null, original: null, isNew: false, section: 'general', detail: null, detailLoading: false,
    jsonErrors: {}, state: null, stateLoaded: false,
  };
  let root;
  let listEl;
  let editorEl;
  let headerEl;
  let bodyEl;
  let renderTabsFn = () => {};

  const isDirty = () => !!s.draft && (s.isNew || !deepEqual(s.draft, s.original));

  async function load({ fresh = false } = {}) {
    const [ints, conns] = await Promise.all([ctx.data.integrations({ fresh }), ctx.data.connections({ fresh })]);
    s.list = ints.items;
    s.loadErrors = ints.errors;
    s.connections = conns.items;
    try { s.protocols = await ctx.data.protocols(); s.protocolsError = null; } catch (e) { s.protocols = []; s.protocolsError = e.message; }
    ctx.data.status().then((st) => { s.status = st; renderList(); if (s.draft) renderHeader(); }).catch(() => {});
  }

  const statusFor = (id) => s.status?.integrations.find((i) => i.id === id);
  const protocolEntry = (id) => s.protocols.find((p) => p.id === id);

  // ------------------------------------------------------------ list

  function renderList() {
    if (!listEl) return;
    mount(listEl,
      h('div', { class: 'flex items-center justify-between mb-2' },
        h('div', { class: 'section-label' }, `Integrations (${s.list.length})`),
        button('New', { size: 'sm', variant: 'primary', iconName: 'plus', onClick: newIntegrationFlow })),
      s.list.length === 0 && !s.isNew ? h('div', { class: 'text-sm text-slate-500 p-3' }, 'No integrations yet.') : null,
      h('div', { class: 'list' },
        s.isNew ? item({ ...s.draft, name: s.draft.name || 'New integration' }, true, 'unsaved') : null,
        s.list.map((i) => item(i, !s.isNew && s.selected === i.id))),
      s.loadErrors.map((e) => errorBox(`${e.path}: ${e.message}`)));
  }

  function item(i, active, note) {
    const st = statusFor(i.id);
    const lvl = note ? 'info' : i.enabled === false ? 'muted' : st ? stateLevel(st.state) : 'muted';
    return h('button', { class: `nav-item ${active ? 'is-active' : ''}`, onClick: () => select(i.id) },
      dot(lvl),
      h('div', { class: 'min-w-0 flex-1 text-left' },
        h('div', { class: 'font-medium text-sm truncate' }, i.name || i.id),
        h('div', { class: 'text-xs text-slate-500 truncate' }, [i.protocol?.id || 'no protocol', i.role, i.connection].filter(Boolean).join(' · '))),
      note ? badge(note, 'info') : i.enabled === false ? badge('off', 'muted') : i.readOnly ? badge('RO', 'muted', 'Read-only') : null);
  }

  async function select(id) {
    if (!s.isNew && s.selected === id) return;
    if (isDirty() && !(await ctx.confirmDiscard())) return;
    ctx.navigate('integrations', id);
  }

  function open(id, section) {
    const it = s.list.find((x) => x.id === id);
    s.isNew = false;
    s.jsonErrors = {};
    s.state = null;
    s.stateLoaded = false;
    if (section && SECTIONS.some((x) => x.id === section)) s.section = section;
    if (!it) { s.selected = null; s.draft = null; renderList(); renderEditor(); return; }
    s.selected = id;
    const { _file, ...clean } = it;
    s.draft = normalise(structuredClone(clean));
    s.original = structuredClone(s.draft);
    renderList();
    renderEditor();
    loadDetail();
  }

  function normalise(it) {
    it.protocol = typeof it.protocol === 'string' ? { id: it.protocol } : it.protocol || { id: '' };
    it.params = it.params || {};
    it.mapping = it.mapping || {};
    it.mapping.assets = it.mapping.assets || [];
    it.mapping.pointTemplates = it.mapping.pointTemplates || [];
    it.mapping.templates = it.mapping.templates || [];
    it.writePolicy = it.writePolicy || {};
    it.select = it.select || structuredClone(DEFAULT_SELECT);
    return it;
  }

  async function newIntegrationFlow() {
    if (isDirty() && !(await ctx.confirmDiscard())) return;
    const r = await newIntegrationDialog(s.list.map((i) => i.id));
    if (!r) return;
    s.isNew = true;
    s.selected = null;
    s.section = 'general';
    s.jsonErrors = {};
    s.draft = newIntegration(r.id);
    s.draft.name = r.name;
    if (s.connections.length === 1) s.draft.connection = s.connections[0].id;
    s.original = null;
    s.detail = null;
    renderList();
    renderEditor();
  }

  async function loadDetail() {
    const entry = protocolEntry(s.draft?.protocol?.id);
    if (!entry) { s.detail = null; renderBody(); return; }
    s.detailLoading = true;
    try {
      s.detail = await ctx.store.protocolDetail(entry);
    } catch (e) {
      s.detail = { ...entry, error: e.message };
    }
    s.detailLoading = false;
    // parameter defaults are not written: the engine applies them; the form shows them as placeholders
    if (s.draft && !s.draft.role) {
      const roles = protocolRoles(s.detail);
      if (roles.length === 1) s.draft.role = roles[0];
    }
    renderHeader();
    renderBody();
  }

  // ------------------------------------------------------------ editor shell

  function renderEditor() {
    if (!editorEl) return;
    if (!s.draft) {
      mount(editorEl, s.list.length === 0
        ? emptyState({
          iconName: 'link', title: 'Create your first integration',
          body: 'An integration picks a protocol (Sparkplug B, UDMI, a custom definition), a role (host ingests devices; edge exports NF points), a connection, and the points to exchange.',
          action: s.connections.length
            ? button('New integration', { variant: 'primary', iconName: 'plus', onClick: newIntegrationFlow })
            : button('Create a connection first', { variant: 'primary', iconName: 'plug', onClick: () => ctx.navigate('connections') }),
        })
        : emptyState({ iconName: 'link', title: 'Select an integration', body: 'Choose an integration on the left, or create a new one.' }));
      return;
    }
    headerEl = h('div');
    bodyEl = h('div');
    const tabs = h('div', { class: 'subtabs' });
    const renderTabs = () => mount(tabs, SECTIONS.map((x) => h('button', {
      class: `subtab ${s.section === x.id ? 'is-active' : ''}`,
      onClick: () => { s.section = x.id; renderTabs(); renderBody(); },
    }, x.label, x.id === 'mapping' ? h('span', { class: 'count' }, String((s.draft.mapping.assets.length || 0) + (s.draft.mapping.pointTemplates.length || 0) + ((s.draft.mapping.templates || []).length || 0))) : null,
    x.id === 'pinned' ? h('span', { class: 'count' }, String(pinnedRows(s.draft.pinned).length)) : null)));
    renderTabs();
    renderTabsFn = renderTabs;
    mount(editorEl, headerEl, tabs, bodyEl);
    renderHeader();
    renderBody();
  }

  function renderHeader() {
    if (!headerEl || !s.draft) return;
    const st = statusFor(s.draft.id);
    const dirty = isDirty();
    const d = s.draft;
    mount(headerEl, h('div', { class: 'editor-head' },
      h('div', { class: 'min-w-0' },
        h('div', { class: 'flex items-center gap-2 flex-wrap' },
          h('h2', { class: 'text-lg font-semibold text-slate-900 truncate' }, d.name || d.id),
          d.protocol?.id ? badge(`${d.protocol.id}${d.protocol.version ? ' ' + d.protocol.version : ''}`, 'purple') : null,
          d.role ? badge(d.role, 'muted') : null,
          d.enabled ? badge('enabled', 'ok') : badge('disabled', 'muted'),
          d.readOnly ? badge('read-only', 'info', 'No writes into NF: write/command routes are off and NF writes are refused; ingest continues') : null,
          st ? badge(st.state, stateLevel(st.state), st.lastError || '') : null,
          dirty ? badge('unsaved changes', 'warn') : null),
        st ? h('div', { class: 'text-xs text-slate-500 mt-1' },
          `${fmtNumber(st.points)} points · last publish ${relTime(st.lastPublish)} · errors ${fmtNumber(st.errors)}`,
          st.lastError ? h('span', { class: 'text-red-700' }, ` · ${st.lastError}`) : null) : null),
      h('div', { class: 'flex items-center gap-2 flex-wrap' },
        h('div', { class: 'mr-1' }, toggle(!!d.enabled, (c) => { d.enabled = c; renderHeader(); }, { label: 'Enabled' })),
        !s.isNew ? button('Preview', { iconName: 'eye', onClick: () => ctx.navigate('preview', d.id) }) : null,
        !s.isNew ? button('Validate', { iconName: 'beaker', onClick: (e) => validateRemote(e.currentTarget) }) : null,
        !s.isNew ? button('', { variant: 'ghost', iconName: 'trash', title: 'Delete integration', onClick: remove }) : null,
        dirty && !s.isNew ? button('Revert', { variant: 'ghost', onClick: () => open(s.selected) }) : null,
        s.isNew ? button('Cancel', { variant: 'ghost', onClick: () => { s.isNew = false; s.draft = null; open(s.list[0]?.id ?? null); } }) : null,
        button('Save', { variant: 'primary', iconName: 'save', disabled: !dirty, onClick: (e) => save(e.currentTarget) }))));
  }

  function changed() { renderHeader(); renderTabsFn(); }

  function renderBody() {
    if (!bodyEl || !s.draft) return;
    const scroll = editorEl.scrollTop;
    switch (s.section) {
      case 'general': mount(bodyEl, renderGeneral()); break;
      case 'select': mount(bodyEl, renderSelect()); break;
      case 'writes': mount(bodyEl, renderWrites()); break;
      case 'mapping': mount(bodyEl, renderMapping()); break;
      case 'pinned': mount(bodyEl, renderPinned()); break;
      default: mount(bodyEl);
    }
    editorEl.scrollTop = scroll;
  }

  // ------------------------------------------------------------ general

  function renderGeneral() {
    const d = s.draft;
    const entry = protocolEntry(d.protocol.id);
    const roles = protocolRoles(s.detail || entry);
    const conn = s.connections.find((c) => c.id === d.connection);
    const constraintIssues = conn && s.detail ? checkConstraints(conn, s.detail.connection) : [];
    const inbound = s.detail && d.role ? roleHasInbound(s.detail, d.role) : null;

    const protoSel = h('select', {
      class: 'input',
      onChange: (e) => {
        const p = protocolEntry(e.target.value);
        d.protocol = { id: e.target.value, version: p?.version ? `^${String(p.version).split('.')[0]}` : '' };
        d.role = '';
        d.params = {};
        s.detail = null;
        changed();
        renderBody();
        loadDetail();
      },
    }, h('option', { value: '' }, '— choose a protocol —'),
    s.protocols.map((p) => h('option', { value: p.id, selected: p.id === d.protocol.id, disabled: p.valid === false }, `${p.name || p.id} (${p.id} ${p.version || ''})${p.valid === false ? ' — invalid' : ''}${p.source === 'local' ? ' · local' : ''}`)),
    d.protocol.id && !entry ? h('option', { value: d.protocol.id, selected: true }, `${d.protocol.id} (not in library)`) : null);

    const roleCtl = h('div', { class: 'seg' }, ['host', 'edge'].map((r) => {
      const allowed = !roles.length ? !!d.protocol.id : roles.includes(r);
      return h('button', {
        type: 'button', class: `seg-btn ${d.role === r ? 'is-active' : ''}`, disabled: !allowed,
        title: allowed ? '' : `Protocol has no ${r} role`,
        onClick: () => { d.role = r; changed(); renderBody(); },
      }, r === 'host' ? 'Host (ingest)' : 'Edge (export)');
    }));

    const connSel = h('select', { class: 'input', onChange: (e) => { d.connection = e.target.value; changed(); renderBody(); } },
      h('option', { value: '' }, '— choose a connection —'),
      s.connections.map((c) => h('option', { value: c.id, selected: c.id === d.connection }, `${c.name || c.id} (${providerLabel(c.provider)})`)),
      d.connection && !conn ? h('option', { value: d.connection, selected: true }, `${d.connection} (missing)`) : null);

    const paramFields = s.detail ? fieldsFromParameters(s.detail.parameters, d.role || undefined) : [];

    return h('div', { class: 'space-y-4' },
      s.protocolsError ? errorBox(`Could not load the protocol library: ${s.protocolsError}`) : null,
      card('Integration', h('div', { class: 'space-y-4' },
        h('div', { class: 'form-grid' },
          field('Display name', h('input', { class: 'input', value: d.name || '', onInput: (e) => { d.name = e.target.value; changed(); } })),
          field('ID', h('input', { class: 'input mono', value: d.id, disabled: true }), { hint: `local/integrations/${d.id}.json` }),
          field('Protocol', protoSel, { required: true, hint: entry?.description || (entry ? `${entry.source} definition` : undefined) }),
          field('Version range', h('input', { class: 'input mono', value: d.protocol.version || '', placeholder: '^1', onChange: (e) => { d.protocol.version = e.target.value || undefined; changed(); } }), { hint: 'semver range, e.g. ^1' }),
          field('Role', roleCtl, { required: true, hint: s.detailLoading ? 'Loading protocol…' : roles.length ? `This protocol defines: ${roles.join(', ')}` : undefined }),
          field('Connection', connSel, { required: true, hint: conn ? `${conn.host || ''}${conn.port ? ':' + conn.port : ''}` : undefined })),
        constraintIssues.length ? callout('warn', h('div', { class: 'font-medium' }, 'Connection does not meet the protocol constraints; the engine will refuse to start:'), h('ul', { class: 'list-disc pl-4' }, constraintIssues.map((x) => h('li', null, x)))) : null,
        h('div', { class: 'flex flex-wrap gap-6 items-start pt-1' },
          h('div', { class: 'space-y-1' }, toggle(!!d.readOnly, (c) => { d.readOnly = c; changed(); renderBody(); }, { label: 'Read-only (diode)' }),
            h('div', { class: 'field-hint max-w-xs' }, 'Inbound routes are not subscribed and all writes are refused, whatever the protocol says.')),
          h('div', { class: 'space-y-1' },
            field('Runtime validation', h('select', { class: 'input w-40', onChange: (e) => { d.validate = e.target.value; changed(); } },
              ['warn', 'drop', 'off'].map((v) => h('option', { value: v, selected: (d.validate || 'warn') === v }, v))), { hint: 'Apply protocol validation rules to every outbound payload' }))),
        d.readOnly && inbound ? callout('info', 'Write, config and command routes are disabled while read-only is on. Data routes (host ingest) keep running.') : null)),
      card('Parameters', s.detailLoading ? spinner('Loading protocol parameters…')
        : !d.protocol.id ? h('div', { class: 'text-sm text-slate-500' }, 'Choose a protocol to see its parameters.')
          : s.detail?.error ? errorBox(s.detail.error)
            : paramFields.length === 0 ? h('div', { class: 'text-sm text-slate-500' }, 'This protocol has no parameters for this role.')
              : renderFieldGroups(paramFields, (f) => ({
                get: () => d.params[f.path],
                set: (v) => { if (v === undefined) delete d.params[f.path]; else d.params[f.path] = v; changed(); },
              })), { subtitle: 'Templates read these as params.<name>' }),
      card('Overrides', jsonEditor('overrides', () => d.overrides || {}, (v) => { d.overrides = v; }, { rows: 6, hint: 'Deep-merged over the protocol definition (format §9). Use to customise a protocol without forking it.' }), { subtitle: 'Advanced' }));
  }

  // ------------------------------------------------------------ point selection

  function jsonEditor(key, get, set, { rows = 10, hint } = {}) {
    let err;
    const ta = h('textarea', {
      class: 'input mono', rows, spellcheck: 'false',
      onInput: () => {
        try {
          const v = ta.value.trim() === '' ? undefined : JSON.parse(ta.value);
          if (v !== undefined && (typeof v !== 'object' || v === null)) throw new Error('must be a JSON object');
          delete s.jsonErrors[key];
          err.textContent = '';
          ta.classList.remove('is-invalid');
          set(v);
        } catch (e) {
          s.jsonErrors[key] = e.message;
          err.textContent = e.message;
          ta.classList.add('is-invalid');
        }
        changed();
      },
    }, JSON.stringify(get() ?? {}, null, 2));
    return h('div', { class: 'space-y-1' }, ta, err = h('div', { class: 'field-error' }, s.jsonErrors[key] || ''), hint ? h('div', { class: 'field-hint' }, hint) : null);
  }

  function renderSelect() {
    const d = s.draft;
    d.select = d.select || {};
    const isHost = d.role === 'host';
    return h('div', { class: 'space-y-4' },
      isHost ? callout('info', 'Host-role integrations ingest remote devices; point selection only applies to the edge role (export). It is kept but ignored.') : null,
      card('Points to export', h('div', { class: 'space-y-3' },
        h('div', { class: 'form-grid' },
          field('Layer', h('input', { class: 'input mono', value: d.select.layer || '', placeholder: 'model', onInput: (e) => { d.select.layer = e.target.value || undefined; changed(); } }), { hint: 'Attribute layer the query runs against' })),
        field('Structured query (JSON)', jsonEditor('select.query', () => d.select.query, (v) => { d.select.query = v; }, { rows: 12 })),
        h('details', { class: 'advanced', open: true }, h('summary', null, icon('chevron', 'w-3.5 h-3.5 chev'), 'Query help'), pre(QUERY_HELP.replace(/&/g, '&amp;').replace(/</g, '&lt;'), 'text-xs mt-2'))),
      { subtitle: 'Overrides the protocol default export.select' }));
  }

  // ------------------------------------------------------------ write policy

  function renderWrites() {
    const d = s.draft;
    const wp = d.writePolicy || (d.writePolicy = {});
    const fields = visibleFields(WRITE_POLICY_FIELDS.map((f, i) => ({ ...f, key: f.path, group: f.advanced ? 'Advanced' : 'Policy', order: i, providers: null })), wp, null);
    const holder = h('div');
    const draw = () => mount(holder, h('div', { class: 'form-grid' }, fields.map((f) => renderField(f, {
      get: () => wp[f.path],
      set: (v) => {
        if (v === undefined) delete wp[f.path]; else wp[f.path] = v;
        changed();
        if (f.path === 'onLocalOverride') renderBody();
      },
      disabled: d.readOnly,
    }))));
    draw();
    const roleNote = d.role === 'host'
      ? 'Host role: governs what is published when the command service relinquishes or expires an NF write.'
      : 'Edge role: governs how inbound MQTT commands become NF command-service writes.';
    return h('div', { class: 'space-y-4' },
      d.readOnly ? callout('warn', 'Read-only is on: writes into NF (and host-role NF writes to the broker) are refused, so this policy is not used.') : null,
      card('Write policy', h('div', { class: 'space-y-3' }, h('p', { class: 'text-sm text-slate-600' }, roleNote, ' Unset fields inherit the protocol default; mapping rows can override per point (map.writePolicy).'), holder),
        { subtitle: 'All writes go through the NF command service (format §8)', actions: button('Reset to protocol default', { size: 'sm', variant: 'ghost', onClick: () => { d.writePolicy = {}; changed(); renderBody(); } }) }));
  }

  // ------------------------------------------------------------ mapping

  function renderMapping() {
    return h('div', { class: 'space-y-4' },
      callout('info', 'Assets match a device and provide per-device fields (site, floor, IFC GUID, room). Point templates match a point by asset ', h('code', { class: 'kbd' }, 'subtype'), ' plus a point predicate and provide the external name and per-point fields. Templates see them as ', h('code', { class: 'kbd' }, 'p.asset'), ' and ', h('code', { class: 'kbd' }, 'p.map'), '.'),
      h('div', { class: 'flex flex-wrap items-center gap-2' },
        button('Import mapping files', { size: 'sm', iconName: 'upload', onClick: importWorkbook }),
        h('span', { class: 'text-xs text-slate-500' }, 'Pick the MQTT Mapping workbook (.xlsx), or its templates, assets and point templates tabs saved as CSV. Each sheet or file goes to the table its name (or, for a sheet, its headers) suggests.')),
      mappingTable('templates', 'Message templates', 'One row per message type (events/pointset, state, metadata, config). A topic or payload here replaces the protocol\'s for this integration; the topic uses the route\'s own syntax ({{ }} for outbound, {name} for inbound); payload is JSON or YAML.'),
      mappingTable('assets', 'Assets', 'One row per device. Match columns are match.<attribute>. A payloadTypes column (e.g. "metadata, state, events/pointset, config") limits which messages the asset gets; empty = all.'),
      mappingTable('pointTemplates', 'Point templates', 'One row per point kind, by asset subtype.'));
  }

  async function importWorkbook() {
    const files = await pickFiles('.csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    if (!files.length) return;
    const parts = [];
    for (const f of files) {
      if (f.base64 !== undefined) {
        // the workbook is read by the app (lib/mapping/xlsx.js), one part per sheet
        try {
          toast(`Reading ${f.name}…`, 'info');
          const r = await ctx.api.admin('mapping-import', { xlsx: f.base64 }, { timeoutMs: 60_000 });
          for (const sh of r.sheets || []) {
            parts.push({ file: `${f.name} › ${sh.sheet}`, kind: sh.kind, rows: sh.rows || [], columns: [], errors: (sh.warnings || []).map((message) => ({ row: 0, message })) });
          }
        } catch (e) {
          parts.push({ file: f.name, kind: null, rows: [], columns: [], errors: [{ row: 0, message: e.message || String(e) }] });
        }
        continue;
      }
      const kind = guessMappingKind(f.name);
      parts.push(kind ? Object.assign({ file: f.name, kind }, csvToMapping(kind, f.text)) : { file: f.name, kind: null, rows: [], errors: [{ row: 0, message: 'cannot tell which table this file is for: put "template", "asset" or "point" in its name' }], columns: [] });
    }
    const usable = parts.filter((p) => p.kind && p.rows.length);
    const labels = { templates: 'Message templates', assets: 'Assets', pointTemplates: 'Point templates' };
    const choice = await modal({
      title: `Import ${parts.length} mapping table(s) from ${files.length} file(s)`,
      body: h('div', { class: 'space-y-3 text-sm' },
        h('ul', { class: 'space-y-2' }, parts.map((p) => h('li', null,
          h('div', null, h('span', { class: 'mono text-xs' }, p.file), ' → ', p.kind ? h('b', null, labels[p.kind]) : h('i', null, 'skipped'), p.kind ? ` · ${p.rows.length} row(s)` : ''),
          p.errors.length ? h('ul', { class: 'list-disc pl-5 text-amber-700 max-h-28 overflow-auto' }, p.errors.slice(0, 20).map((e) => h('li', null, e.row ? `row ${e.row}: ${e.message}` : e.message))) : null))),
        h('p', null, 'Replace the rows of those tables, or append to them?')),
      actions: (close) => [
        button('Cancel', { onClick: () => close(undefined) }),
        button('Append', { onClick: () => close('append'), disabled: !usable.length }),
        button('Replace', { variant: 'primary', onClick: () => close('replace'), disabled: !usable.length }),
      ],
    });
    if (!choice) return;
    const replaced = new Set();
    for (const p of usable) {
      const cur = choice === 'replace' && !replaced.has(p.kind) ? [] : s.draft.mapping[p.kind] || [];
      replaced.add(p.kind);
      s.draft.mapping[p.kind] = [...cur, ...p.rows];
    }
    toast(`Imported ${usable.reduce((n, p) => n + p.rows.length, 0)} row(s). Save to apply.`, 'success');
    changed();
    renderBody();
  }

  function mappingTable(kind, title, subtitle) {
    const rows = s.draft.mapping[kind];
    const extraCols = s[`cols_${kind}`] || (s[`cols_${kind}`] = []);
    const cols = [...new Set([...mappingColumns(kind, rows), ...extraCols])];
    const holder = h('div');
    const redraw = () => { renderBody(); };
    const cell = (row, c) => {
      const isMatch = c.startsWith('match.');
      const v = isMatch ? row.match?.[c.slice(6)] : row[c];
      // a list of words (payloadTypes) reads as "a, b"; parseCell splits it again
      const text = v === undefined ? '' : Array.isArray(v) && v.every((x) => typeof x !== 'object') ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return h('td', null, h('input', {
        class: 'cell', value: text,
        onChange: (e) => {
          const nv = parseCell(c, e.target.value);
          if (isMatch) {
            row.match = row.match || {};
            if (nv === undefined) delete row.match[c.slice(6)]; else row.match[c.slice(6)] = nv;
            if (!Object.keys(row.match).length) delete row.match;
          } else if (nv === undefined) delete row[c]; else row[c] = nv;
          changed();
        },
      }));
    };
    const table = rows.length === 0
      ? h('div', { class: 'text-sm text-slate-500 py-4 text-center' }, 'No rows. Add rows or import a CSV.')
      : h('div', { class: 'table-wrap' }, h('table', { class: 'tbl tbl-edit' },
        h('thead', null, h('tr', null, h('th', { class: 'w-8' }, '#'), cols.map((c) => h('th', { class: c.startsWith('match.') ? 'th-match' : '' }, c)), h('th', { class: 'w-8' }))),
        h('tbody', null, rows.map((r, i) => h('tr', null,
          h('td', { class: 'text-xs text-slate-400 text-right pr-1' }, String(i + 1)),
          cols.map((c) => cell(r, c)),
          h('td', null, button('', { size: 'sm', variant: 'ghost', iconName: 'trash', title: 'Delete row', onClick: () => { rows.splice(i, 1); changed(); redraw(); } })))))));
    mount(holder, table);
    return card(title, holder, {
      subtitle: `${rows.length} row(s) · ${subtitle}`,
      actions: [
        button('Row', { size: 'sm', iconName: 'plus', onClick: () => { rows.push({}); changed(); redraw(); } }),
        button('Column', {
          size: 'sm', iconName: 'plus',
          onClick: async () => {
            const name = await promptDialog({
              title: 'Add column', label: 'Column name', placeholder: kind === 'assets' ? 'match.equipRef, room or payloadTypes' : kind === 'templates' ? 'codec or description' : 'match.class or telemetryType',
              hint: 'Use match.<attribute> for match predicates; anything else becomes a row field.',
              validate: (v) => (!v.trim() ? 'Required' : cols.includes(v.trim()) ? 'Column exists' : /^[A-Za-z_][\w.-]*$/.test(v.trim()) ? null : 'Letters, digits, _ . - only'),
            });
            if (name) { extraCols.push(name.trim()); redraw(); }
          },
        }),
        button('Import CSV', { size: 'sm', iconName: 'upload', onClick: () => importCsv(kind) }),
        button('Export CSV', { size: 'sm', iconName: 'download', disabled: !rows.length, onClick: () => download(`${s.draft.id}-${kind}.csv`, mappingToCsv(kind, rows), 'text/csv') }),
      ],
    });
  }

  async function importCsv(kind) {
    const f = await pickFile('.csv,text/csv');
    if (!f) return;
    const { rows, errors, columns } = csvToMapping(kind, f.text);
    const existing = s.draft.mapping[kind].length;
    const choice = await modal({
      title: `Import ${f.name}`,
      body: h('div', { class: 'space-y-3 text-sm' },
        h('p', null, `${rows.length} row(s), columns: `, h('span', { class: 'mono text-xs' }, columns.join(', '))),
        errors.length ? callout('warn', h('div', { class: 'font-medium' }, `${errors.length} issue(s):`), h('ul', { class: 'list-disc pl-4 max-h-40 overflow-auto' }, errors.slice(0, 50).map((e) => h('li', null, `row ${e.row}: ${e.message}`)))) : null,
        existing ? h('p', null, `The table has ${existing} row(s). Replace them, or append?`) : null),
      actions: (close) => [
        button('Cancel', { onClick: () => close(undefined) }),
        existing ? button('Append', { onClick: () => close('append'), disabled: !rows.length }) : null,
        button(existing ? 'Replace' : 'Import', { variant: 'primary', onClick: () => close('replace'), disabled: !rows.length }),
      ],
    });
    if (!choice) return;
    s.draft.mapping[kind] = choice === 'append' ? [...s.draft.mapping[kind], ...rows] : rows;
    toast(`Imported ${rows.length} row(s). Save to apply.`, 'success');
    changed();
    renderBody();
  }

  // ------------------------------------------------------------ pinned names

  function renderPinned() {
    const holder = h('div');
    const draw = (filter = '') => {
      const fromConfig = pinnedRows(s.draft.pinned);
      const fromState = s.state ? pinnedRows(s.state.pinned_names || s.state.pinned || s.state.pinnedNames) : [];
      const seen = new Set(fromConfig.map((r) => r.key));
      const all = [...fromConfig.map((r) => ({ ...r, src: 'config' })), ...fromState.filter((r) => !seen.has(r.key)).map((r) => ({ ...r, src: 'state' }))];
      const q = filter.toLowerCase();
      const rows = q ? all.filter((r) => String(r.key).toLowerCase().includes(q) || String(r.name).toLowerCase().includes(q)) : all;
      mount(holder,
        !s.stateLoaded ? spinner('Loading runtime state…') : null,
        all.length === 0 && s.stateLoaded ? emptyState({ iconName: 'lock', title: 'No pinned names', body: 'When the protocol pins external names (export.pin), the first rendered name of each point is frozen here so consumers keep a stable identifier across NF renames.' }) : null,
        rows.length ? h('div', { class: 'table-wrap max-h-[480px]' }, h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Point (uuid / key)'), h('th', null, 'Pinned external name'), h('th', null, 'Since'), h('th', null, 'Source'))),
          h('tbody', null, rows.slice(0, 2000).map((r) => h('tr', null,
            h('td', { class: 'mono text-xs' }, r.key), h('td', { class: 'mono text-xs' }, r.name ?? ''),
            h('td', { class: 'text-xs text-slate-500' }, r.since ? relTime(r.since) : '—'), h('td', null, badge(r.src, 'muted'))))))) : null,
        rows.length > 2000 ? h('div', { class: 'text-xs text-slate-500' }, `Showing 2000 of ${rows.length}`) : null);
      return all.length;
    };
    const filterInput = h('input', { class: 'input w-56', placeholder: 'Filter…', onInput: (e) => draw(e.target.value) });
    draw();
    if (!s.stateLoaded && !s.isNew) {
      ctx.store.loadState(s.draft.id).then((st) => { s.state = st; }).catch(() => { s.state = null; }).finally(() => { s.stateLoaded = true; if (s.section === 'pinned') draw(filterInput.value); });
    } else if (s.isNew) s.stateLoaded = true;
    return card('Pinned names', holder, {
      subtitle: 'Frozen external names per point (pinned_names behavior)',
      actions: [filterInput, button('Reset pinned names…', { size: 'sm', variant: 'danger', iconName: 'refresh', disabled: s.isNew, onClick: resetPinned })],
    });
  }

  async function resetPinned() {
    const ok = await confirmDialog({
      title: 'Reset pinned names?',
      danger: true,
      confirmLabel: 'Reset pinned names',
      typeToConfirm: s.draft.id,
      message: h('div', { class: 'space-y-2' },
        callout('error', h('div', { class: 'font-semibold' }, 'This can break downstream consumers.'),
          'Every point gets its external name re-rendered from the current NF names. Consumers that key on names (SDLT tag names, UDMI point names, Sparkplug metric names) will see new identifiers and may lose history or alarms.'),
        h('p', null, 'Do this only with the customer\'s agreement. The integration is saved and the engine reloaded immediately.')),
    });
    if (!ok) return;
    try {
      s.draft.pinned = {};
      s.original.pinned = {};
      const saved = await ctx.store.saveIntegration({ ...s.original, pinned: {} });
      if (s.state) {
        const st = { ...s.state };
        let touched = false;
        for (const k of ['pinned_names', 'pinned', 'pinnedNames']) if (k in st) { delete st[k]; touched = true; }
        if (touched) await ctx.store.saveState(saved.id, st);
        s.state = st;
      }
      ctx.data.integrations.invalidate();
      toast('Pinned names reset', 'success');
      await ctx.reloadEngine({ quiet: true });
      renderBody();
    } catch (e) {
      toast(`Reset failed: ${e.message}`, 'error');
    }
  }

  // ------------------------------------------------------------ actions

  async function save(btn) {
    const keys = Object.keys(s.jsonErrors);
    if (keys.length) { toast(`Fix invalid JSON in: ${keys.join(', ')}`, 'error'); return false; }
    const errs = validateIntegration(s.draft, { protocols: s.protocols, connections: s.connections });
    if (errs.length) {
      toast(h('div', null, h('div', { class: 'font-medium' }, 'Fix these before saving:'), h('ul', { class: 'list-disc pl-4' }, errs.slice(0, 6).map((e) => h('li', null, e.message)))), 'error');
      return false;
    }
    return busy(btn, async () => {
      try {
        const saved = await ctx.store.saveIntegration(s.draft);
        ctx.data.integrations.invalidate();
        toast(`Saved ${saved.id}`, 'success');
        s.isNew = false;
        await load({ fresh: true });
        if (s.selected !== saved.id) history.replaceState(null, '', `#/integrations/${encodeURIComponent(saved.id)}`);
        open(saved.id);
        ctx.reloadEngine({ quiet: true });
        return true;
      } catch (e) {
        toast(`Save failed: ${e.message}`, 'error');
        return false;
      }
    });
  }

  async function validateRemote(btn) {
    await busy(btn, async () => {
      try {
        const r = await ctx.api.admin('validate', { integration: s.draft.id });
        const errors = r?.errors || [];
        const warnings = r?.warnings || [];
        await modal({
          title: `Validate ${s.draft.id}`,
          wide: true,
          body: h('div', { class: 'space-y-3 text-sm' },
            r?.valid === false || errors.length ? callout('error', `${errors.length} error(s)`) : callout('success', 'Valid'),
            errors.length ? h('ul', { class: 'issue-list' }, errors.map((e) => h('li', null, e.path ? h('code', { class: 'kbd mr-1' }, e.path) : null, e.message || String(e)))) : null,
            warnings.length ? h('ul', { class: 'issue-list' }, warnings.map((e) => h('li', null, e.message || String(e)))) : null,
            r && !errors.length && !warnings.length ? pre(highlightJson(JSON.stringify(r, null, 2)), 'text-xs max-h-80') : null),
          actions: (close) => [button('Close', { onClick: () => close() })],
        });
      } catch (e) {
        toast(`Validate failed: ${e.message}`, 'error');
      }
    });
  }

  async function remove() {
    const ok = await confirmDialog({
      title: `Delete integration ${s.draft.id}?`,
      message: 'The integration file is deleted and the engine stops it. Runtime state (pinned names, alias tables) in local/state is kept.',
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await ctx.store.deleteIntegration(s.draft.id);
      ctx.data.integrations.invalidate();
      toast(`Deleted ${s.draft.id}`, 'success');
      s.draft = null;
      await load({ fresh: true });
      ctx.navigate('integrations');
      open(s.list[0]?.id ?? null);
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
      if (params[0]) open(params[0], params[1]);
      else if (s.list.length) open(s.list[0].id);
      else renderEditor();
    },
    setParams(params) {
      if (params[0] && params[0] !== s.selected) open(params[0], params[1]);
      else if (!params[0] && !s.isNew && s.list.length && !s.selected) open(s.list[0].id);
    },
    unmount() {},
  };
}

function newIntegrationDialog(existing) {
  let name;
  let id;
  let err;
  let idTouched = false;
  return modal({
    title: 'New integration',
    body: h('div', { class: 'space-y-3' },
      field('Display name', name = h('input', { class: 'input', placeholder: 'Electracom HV', onInput: () => { if (!idTouched) id.value = slugId(name.value); } })),
      field('ID', id = h('input', { class: 'input mono', placeholder: 'electracom-hv', onInput: () => { idTouched = true; } }), { hint: 'Lowercase; file name and identity in status and pinned names' }),
      h('p', { class: 'text-xs text-slate-500' }, 'The integration is created disabled. Choose protocol, role and connection next, preview, then enable.'),
      err = h('div', { class: 'field-error' })),
    actions: (close) => [
      button('Cancel', { onClick: () => close(undefined) }),
      button('Create', {
        variant: 'primary',
        onClick: () => {
          const v = id.value.trim();
          if (!isValidId(v)) { err.textContent = 'ID must start with a letter or digit and use only a-z, 0-9, - and _'; return; }
          if (existing.includes(v)) { err.textContent = `An integration "${v}" already exists`; return; }
          close({ id: v, name: name.value.trim() || v });
        },
      }),
    ],
  });
}
