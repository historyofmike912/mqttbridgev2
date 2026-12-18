// Protocols tab: library, YAML view, import/export, delete local, run fixtures, open in the Editor.

import { h, mount, button, badge, emptyState, spinner, errorBox, callout, card, toast, modal, confirmDialog, busy, icon, download, pickFile, pre, toggle } from '../ui.mjs';
import { highlightYaml, highlightJson, escapeHtml } from '../lib/yaml-highlight.mjs';
import { normaliseFixtureDiff } from '../lib/diff.mjs';
import { protocolFileName } from '../lib/paths.mjs';

export function create(ctx) {
  const s = { list: [], error: null, selected: null, source: null, sourceError: null, fixtures: null, fixturesRunning: false, filter: '' };
  let root;
  let listEl;
  let detailEl;

  async function load({ fresh = false } = {}) {
    try {
      if (fresh) ctx.store.clearProtocolCache();
      s.list = await ctx.data.protocols({ fresh });
      s.error = null;
    } catch (e) {
      s.list = [];
      s.error = e.message;
    }
  }

  const keyOf = (p) => `${p.id}@${p.version || ''}@${p.source}`;
  const current = () => s.list.find((p) => keyOf(p) === s.selected);

  function renderList() {
    const q = s.filter.toLowerCase();
    const filtered = s.list.filter((p) => !q || `${p.id} ${p.name || ''}`.toLowerCase().includes(q));
    const groups = [['Local', filtered.filter((p) => p.source === 'local')], ['Bundled', filtered.filter((p) => p.source !== 'local' && p.source !== 'example')], ['Examples', filtered.filter((p) => p.source === 'example')]];
    mount(listEl,
      h('div', { class: 'flex items-center justify-between mb-2 gap-2' },
        h('div', { class: 'section-label' }, `Library (${s.list.length})`),
        h('div', { class: 'flex gap-1' },
          button('', { size: 'sm', variant: 'ghost', iconName: 'refresh', title: 'Reload library', onClick: async () => { await load({ fresh: true }); renderList(); renderDetail(); } }),
          button('Import', { size: 'sm', variant: 'primary', iconName: 'upload', onClick: importFlow }))),
      h('input', { class: 'input mb-2', placeholder: 'Filter…', value: s.filter, onInput: (e) => { s.filter = e.target.value; renderList(); listEl.querySelector('input')?.focus(); } }),
      s.error ? errorBox(`list-protocols failed: ${s.error}`) : null,
      groups.map(([name, items]) => items.length ? h('div', { class: 'mb-3' },
        h('div', { class: 'text-[11px] uppercase tracking-wide text-slate-400 font-semibold px-1 mb-1' }, name),
        h('div', { class: 'list' }, items.map((p) => h('button', { class: `nav-item ${keyOf(p) === s.selected ? 'is-active' : ''}`, onClick: () => ctx.navigate('protocols', p.id, p.version, p.source) },
          h('span', { class: `dot dot-${p.valid === false ? 'error' : 'ok'}` }),
          h('div', { class: 'min-w-0 flex-1 text-left' },
            h('div', { class: 'font-medium text-sm truncate' }, p.name || p.id),
            h('div', { class: 'text-xs text-slate-500 truncate mono' }, `${p.id} ${p.version || ''}`)),
          p.valid === false ? badge('invalid', 'error') : null)))) : null),
      !s.error && s.list.length === 0 ? h('div', { class: 'text-sm text-slate-500 p-3' }, 'The library is empty.') : null);
  }

  async function openSelected() {
    const p = current();
    s.source = null;
    s.sourceError = null;
    s.fixtures = null;
    renderDetail();
    if (!p) return;
    try { s.source = await ctx.store.readProtocolSource(p); } catch (e) { s.sourceError = e.message; }
    if (current() === p) renderDetail();
  }

  function renderDetail() {
    const p = current();
    if (!p) {
      mount(detailEl, emptyState({
        iconName: 'file', title: s.list.length ? 'Select a protocol' : 'No protocols',
        body: 'Protocol definitions describe topics, codecs, payload templates and behaviors. Bundled ones ship with the app; imported ones live in local/protocols and survive upgrades.',
        action: button('Import a definition', { variant: 'primary', iconName: 'upload', onClick: importFlow }),
      }));
      return;
    }
    let flatten = false;
    const errors = p.errors || [];
    mount(detailEl,
      h('div', { class: 'editor-head' },
        h('div', { class: 'min-w-0' },
          h('div', { class: 'flex items-center gap-2 flex-wrap' },
            h('h2', { class: 'text-lg font-semibold text-slate-900 truncate' }, p.name || p.id),
            badge(`v${p.version || '?'}`, 'purple'),
            badge(p.source, p.source === 'local' ? 'info' : 'muted'),
            p.valid === false ? badge('invalid', 'error') : badge('valid', 'ok'),
            ...(p.roles || []).map((r) => badge(r, 'muted'))),
          h('div', { class: 'text-xs text-slate-500 mt-1 mono truncate' }, p.path || p.id, p.extends ? ` · extends ${p.extends}` : ''),
          p.description ? h('div', { class: 'text-sm text-slate-600 mt-1' }, p.description) : null),
        h('div', { class: 'flex items-center gap-2 flex-wrap' },
          button(p.source === 'local' ? 'Edit' : 'Edit a copy', { iconName: 'edit', title: p.source === 'local' ? 'Open in the Editor tab' : 'Open a copy with its own id in the Editor tab; this protocol is not changed', onClick: () => ctx.navigate('editor', p.id, p.version, p.source) }),
          button('Run fixtures', { iconName: 'play', onClick: (e) => runFixtures(e.currentTarget) }),
          h('div', { class: 'flex items-center gap-2 border border-slate-200 rounded-md pl-2' },
            toggle(false, (c) => { flatten = c; }, { label: 'Flatten', title: 'Resolve extends into one self-contained file' }),
            button('Export', { iconName: 'download', variant: 'ghost', onClick: (e) => exportYaml(e.currentTarget, p, flatten) })),
          p.source === 'local' ? button('', { variant: 'ghost', iconName: 'trash', title: 'Delete local definition', onClick: () => remove(p) }) : null)),
      errors.length ? callout('error', h('div', { class: 'font-medium' }, `${errors.length} validation error(s). The definition is stored but disabled.`),
        h('ul', { class: 'issue-list mt-1' }, errors.map((e) => h('li', null, e.path ? h('code', { class: 'kbd mr-1' }, e.path) : null, e.message || String(e))))) : null,
      renderFixtures(),
      card('Definition', s.sourceError ? errorBox(s.sourceError) : s.source === null ? spinner('Loading YAML…') : yamlView(s.source),
        { subtitle: 'Read-only here. Edit opens it in the Editor tab, which checks it as you type.' }));
  }

  function yamlView(text) {
    const lines = highlightYaml(text).split('\n');
    return h('div', { class: 'code-lines', html: lines.map((l, i) => `<div class="ln"><span class="ln-no">${i + 1}</span><span class="ln-tx">${l || ' '}</span></div>`).join('') });
  }

  function renderFixtures() {
    if (!s.fixturesRunning && !s.fixtures) return null;
    if (s.fixturesRunning) return card('Fixtures', spinner('Running fixtures…'));
    if (s.fixtures.error) return card('Fixtures', errorBox(s.fixtures.error));
    const results = s.fixtures.results;
    const failed = results.filter((r) => !r.ok);
    return card('Fixtures', results.length === 0 ? h('div', { class: 'text-sm text-slate-500' }, 'This definition has no fixtures. Every bundled protocol must have fixtures covering every route (format §11).')
      : h('div', { class: 'space-y-2' }, results.map((r) => fixtureRow(r))),
    {
      subtitle: `${results.length - failed.length}/${results.length} passed`,
      actions: [failed.length ? badge(`${failed.length} failed`, 'error') : badge('all passed', 'ok'), button('', { size: 'sm', variant: 'ghost', iconName: 'x', onClick: () => { s.fixtures = null; renderDetail(); } })],
    });
  }

  function fixtureRow(r) {
    const d = normaliseFixtureDiff(r.diff);
    const errors = r.errors || [];
    const body = [];
    if (errors.length) body.push(h('ul', { class: 'issue-list' }, errors.map((e) => h('li', null, e.path ? h('code', { class: 'kbd mr-1' }, e.path) : null, typeof e === 'string' ? e : e.message || JSON.stringify(e)))));
    if (d.kind === 'entries' && d.entries.length) {
      body.push(h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, h('th', null, 'Path'), h('th', null, 'Expected'), h('th', null, 'Actual'))),
        h('tbody', null, d.entries.map((e) => h('tr', null,
          h('td', { class: 'mono text-xs' }, e.path, e.kind && e.kind !== 'changed' ? h('span', { class: 'text-slate-400' }, ` (${e.kind})`) : null),
          h('td', { class: 'mono text-xs diff-del' }, e.expected === undefined ? '—' : JSON.stringify(e.expected)),
          h('td', { class: 'mono text-xs diff-add' }, e.actual === undefined ? '—' : JSON.stringify(e.actual))))))));
    } else if (d.kind === 'text') {
      body.push(h('pre', { class: 'code text-xs', html: d.text.split('\n').map((l) => `<span class="${l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : ''}">${escapeHtml(l)}</span>`).join('\n') }));
    } else if (d.kind === 'json') {
      body.push(pre(highlightJson(JSON.stringify(d.value, null, 2)), 'text-xs'));
    }
    return h('details', { class: `fixture ${r.ok ? 'is-ok' : 'is-fail'}`, open: !r.ok },
      h('summary', null, h('span', { class: `stage-icon ${r.ok ? 'stage-ok' : 'stage-error'}` }, icon(r.ok ? 'check' : 'x', 'w-3.5 h-3.5')),
        h('span', { class: 'font-medium text-sm' }, r.name), r.role ? badge(r.role, 'muted') : null, r.route ? h('span', { class: 'text-xs text-slate-500 mono' }, r.route) : null),
      body.length ? h('div', { class: 'pt-2 space-y-2' }, body) : h('div', { class: 'text-xs text-slate-500 pt-1' }, r.ok ? 'Matches expectations.' : 'Failed (no details).'));
  }

  // ------------------------------------------------------------ actions

  async function runFixtures(btn) {
    const p = current();
    s.fixturesRunning = true;
    renderDetail();
    await busy(btn, async () => {
      try {
        const r = await ctx.api.admin('fixtures', { id: p.id, version: p.version, path: p.path }, { timeoutMs: 120_000 });
        const results = Array.isArray(r) ? r : r?.results || r?.fixtures || [];
        s.fixtures = { results };
      } catch (e) {
        s.fixtures = { error: e.message };
      }
    });
    s.fixturesRunning = false;
    renderDetail();
  }

  async function exportYaml(btn, p, flatten) {
    await busy(btn, async () => {
      try {
        const yaml = await ctx.store.exportProtocol(p.id, { version: p.version, flatten });
        download(`${p.id}-${p.version || '0'}.nfproto.yaml`, yaml, 'application/yaml');
      } catch (e) {
        toast(`Export failed: ${e.message}`, 'error');
      }
    });
  }

  async function remove(p) {
    const ints = (await ctx.data.integrations()).items.filter((i) => (i.protocol?.id || i.protocol) === p.id);
    const ok = await confirmDialog({
      title: `Delete ${p.id}?`,
      message: h('div', { class: 'space-y-2' }, h('p', null, 'Deletes ', h('code', { class: 'kbd' }, p.path), '.'),
        ints.length ? callout('warn', `Used by ${ints.map((i) => i.name || i.id).join(', ')}. ${p.id} must still resolve (e.g. a bundled version), or these integrations will stop.`) : null),
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await ctx.store.deleteLocalProtocol(p.path);
      toast(`Deleted ${p.path}`, 'success');
      await ctx.reloadEngine({ quiet: true });
      ctx.data.protocols.invalidate();
      await load({ fresh: true });
      ctx.navigate('protocols');
      s.selected = null;
      renderList();
      renderDetail();
    } catch (e) {
      toast(`Delete failed: ${e.message}`, 'error');
    }
  }

  async function importFlow() {
    const f = await pickFile('.yaml,.yml,.json');
    if (!f) return;
    const filename = protocolFileName(f.name);
    let check;
    try {
      check = await ctx.api.admin('validate', { content: f.text, filename }, { timeoutMs: 60_000 });
    } catch (e) {
      check = { valid: false, errors: [{ message: e.message }], transportError: true };
    }
    const errors = check?.errors || [];
    const valid = check?.valid !== false && errors.length === 0;
    const go = await modal({
      title: `Import ${f.name}`,
      wide: true,
      body: h('div', { class: 'space-y-3 text-sm' },
        h('div', null, 'Target: ', h('code', { class: 'kbd' }, `local/protocols/${filename}`)),
        check?.id || check?.metadata ? h('div', null, 'Definition: ', h('b', null, check.name || check.metadata?.name || check.id), ` (${check.id || check.metadata?.id} ${check.version || check.metadata?.version || ''})`) : null,
        valid ? callout('success', 'Valid: schema, template compilation and fixtures passed.')
          : callout('error', h('div', { class: 'font-medium' }, check?.transportError ? 'Validation could not run.' : `${errors.length} error(s). If imported anyway, it is stored but disabled.`),
            h('ul', { class: 'issue-list mt-1 max-h-60 overflow-auto' }, errors.map((e) => h('li', null, e.path ? h('code', { class: 'kbd mr-1' }, e.path) : null, e.message || String(e))))),
        check?.fixtures ? h('div', { class: 'text-xs text-slate-500' }, `Fixtures: ${check.fixtures.filter((x) => x.ok).length}/${check.fixtures.length} passed`) : null),
      actions: (close) => [
        button('Cancel', { onClick: () => close(false) }),
        button(valid ? 'Import' : 'Import anyway', { variant: valid ? 'primary' : 'danger', onClick: () => close(true) }),
      ],
    });
    if (!go) return;
    try {
      const r = await ctx.api.admin('import-protocol', { content: f.text, filename }, { timeoutMs: 60_000 });
      if (r && r.ok === false && !r.path) throw new Error((r.errors || []).map((e) => e.message).join('; ') || r.error || 'import refused');
      toast(r?.valid === false ? `Imported ${filename} (disabled: invalid)` : `Imported ${filename}`, r?.valid === false ? 'info' : 'success');
      ctx.data.protocols.invalidate();
      await load({ fresh: true });
      const hit = s.list.find((p) => p.source === 'local' && (p.path || '').endsWith(filename)) || s.list.find((p) => p.id === r?.id);
      if (hit) ctx.navigate('protocols', hit.id, hit.version, hit.source);
      else renderList();
    } catch (e) {
      toast(`Import failed: ${e.message}`, 'error');
    }
  }

  function applyParams(params) {
    const [id, version, source] = params;
    let p = null;
    if (id) p = s.list.find((x) => x.id === id && (!version || String(x.version) === version) && (!source || x.source === source)) || s.list.find((x) => x.id === id);
    if (!p && !id) p = s.list[0];
    const key = p ? keyOf(p) : null;
    if (key === s.selected && s.source !== null) return;
    s.selected = key;
    renderList();
    openSelected();
  }

  return {
    isDirty: () => false,
    async mount(el, params) {
      root = el;
      mount(root, spinner());
      await load();
      listEl = h('aside', { class: 'master' });
      detailEl = h('div', { class: 'detail' });
      mount(root, h('div', { class: 'master-detail' }, listEl, detailEl));
      applyParams(params);
    },
    setParams: (params) => applyParams(params),
    unmount() {},
  };
}
