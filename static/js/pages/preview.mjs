// Preview tab: render outbound topics/payloads without publishing; inbound dry-run.

import { h, mount, button, badge, emptyState, spinner, errorBox, callout, card, busy, icon, copyText } from '../ui.mjs';
import { highlightJson, escapeHtml } from '../lib/yaml-highlight.mjs';
import { topicSegments } from '../lib/topic.mjs';
import { prettyPayload, fmtBytes } from '../lib/format.mjs';

export function renderTopic(topic) {
  const segs = topicSegments(topic);
  return h('span', { class: 'topic' }, segs.map((sg, i) => [
    i > 0 ? h('span', { class: 'topic-sep' }, '/') : null,
    h('span', { class: `topic-seg topic-${sg.kind}` }, sg.kind === 'empty' ? '' : sg.text),
  ]));
}

function issueList(issues) {
  if (!issues || !issues.length) return null;
  return h('ul', { class: 'issue-list' }, issues.map((x) => h('li', null,
    x.rule ? badge(x.rule, 'warn') : null, ' ',
    x.path ? h('code', { class: 'kbd mr-1' }, x.path) : null,
    typeof x === 'string' ? x : x.message || JSON.stringify(x))));
}

export function create(ctx) {
  const s = { integrations: [], selected: null, device: '', route: '', result: null, running: false, inTopic: '', inPayload: '', inResult: null, inRunning: false };
  let root;
  let outEl;
  let inEl;

  const current = () => s.integrations.find((i) => i.id === s.selected);

  function controls() {
    const it = current();
    const devices = [...new Set((it?.mapping?.assets || []).map((a) => a.device).filter(Boolean))];
    const routes = (it && it._routes) || [];
    return card('Preview', h('div', { class: 'space-y-3' },
      h('div', { class: 'form-grid' },
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Integration'),
          h('select', { class: 'input', onChange: (e) => ctx.navigate('preview', e.target.value) },
            s.integrations.map((i) => h('option', { value: i.id, selected: i.id === s.selected }, `${i.name || i.id}${i.enabled === false ? ' (disabled)' : ''}`)))),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Device / group'),
          h('input', { class: 'input mono', list: 'pv-devices', value: s.device, placeholder: 'all groups (first page)', onInput: (e) => { s.device = e.target.value; } }),
          h('datalist', { id: 'pv-devices' }, devices.map((d) => h('option', { value: d }))),
          h('span', { class: 'field-hint' }, 'Device id from export.device or the assets table; empty renders every group')),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Route'),
          h('input', { class: 'input mono', list: 'pv-routes', value: s.route, placeholder: 'all outbound routes', onInput: (e) => { s.route = e.target.value; } }),
          h('datalist', { id: 'pv-routes' }, routes.map((r) => h('option', { value: r }))))),
      h('div', { class: 'flex items-center gap-2' },
        button('Render outbound', { variant: 'primary', iconName: 'play', onClick: (e) => render(e.currentTarget) }),
        h('span', { class: 'text-xs text-slate-500' }, 'Uses live NF values. Nothing is published.'))));
  }

  async function render(btn) {
    s.running = true;
    s.result = null;
    drawOut();
    await busy(btn, async () => {
      try {
        s.result = await ctx.api.admin('preview', { integration: s.selected, device: s.device || undefined, route: s.route || undefined }, { timeoutMs: 60_000 });
      } catch (e) { s.result = { error: e.message }; }
    });
    s.running = false;
    drawOut();
  }

  function drawOut() {
    if (s.running) return mount(outEl, spinner('Rendering…'));
    const r = s.result;
    if (!r) return mount(outEl);
    if (r.error) return mount(outEl, errorBox(typeof r.error === 'string' ? r.error : JSON.stringify(r.error)));
    const pubs = r.publishes || [];
    const invalid = pubs.filter((p) => p.valid === false).length;
    mount(outEl,
      h('div', { class: 'flex items-center gap-2 mb-2' },
        h('div', { class: 'section-label' }, `${pubs.length} message(s)`),
        invalid ? badge(`${invalid} invalid`, 'error') : pubs.length ? badge('all valid', 'ok') : null),
      pubs.length === 0 ? emptyState({ iconName: 'send', title: 'Nothing rendered', body: 'No points matched, or no outbound route fired for this group. Check the point selection and the device id.' }) : null,
      h('div', { class: 'space-y-3' }, pubs.map((p, i) => {
        const text = p.payload_b64 ? `base64: ${p.payload_b64}` : prettyPayload(p.payload);
        return h('section', { class: `card pub ${p.valid === false ? 'pub-invalid' : ''}` },
          h('div', { class: 'card-head' },
            h('div', { class: 'min-w-0 flex items-center gap-2 flex-wrap' },
              h('span', { class: 'text-xs text-slate-400' }, `#${i + 1}`), renderTopic(p.topic),
              p.route ? badge(p.route, 'muted') : null,
              p.qos !== undefined ? badge(`QoS ${p.qos}`, 'muted') : null,
              p.retain ? badge('retain', 'info') : null,
              p.bytes !== undefined ? h('span', { class: 'text-xs text-slate-500' }, fmtBytes(p.bytes)) : null,
              p.valid === false ? badge('invalid', 'error') : badge('valid', 'ok')),
            h('div', { class: 'flex gap-1' },
              button('', { size: 'sm', variant: 'ghost', iconName: 'copy', title: 'Copy topic', onClick: () => copyText(p.topic) }),
              button('', { size: 'sm', variant: 'ghost', iconName: 'file', title: 'Copy payload', onClick: () => copyText(text) }))),
          h('div', { class: 'card-body space-y-2' },
            issueList(p.issues),
            h('pre', { class: 'code text-xs max-h-[420px]', html: p.payload_b64 || typeof p.payload === 'string' && !/^\s*[[{]/.test(p.payload) ? escapeHtml(text) : highlightJson(text) })));
      })),
      (r.points?.length || r.writes?.length) ? resultTables(r) : null);
  }

  function resultTables(r) {
    const pts = r.points || [];
    const writes = r.writes || [];
    return h('div', { class: 'space-y-3 mt-3' },
      pts.length ? card(`Points (${pts.length})`, h('div', { class: 'table-wrap max-h-[360px]' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Key / name', 'Value', 'Units', 'Timestamp', 'Attributes'].map((c) => h('th', null, c)))),
        h('tbody', null, pts.map((p) => h('tr', null,
          h('td', { class: 'mono text-xs' }, p.name || p.key || p.uuid, p.name && p.key && p.key !== p.name ? h('div', { class: 'text-slate-400' }, p.key) : null),
          h('td', { class: 'mono text-xs' }, p.value === undefined ? h('span', { class: 'text-slate-400' }, 'metadata only') : JSON.stringify(p.value)),
          h('td', { class: 'text-xs' }, p.units || ''),
          h('td', { class: 'text-xs text-slate-500' }, p.timestamp ?? p.ts ?? ''),
          h('td', { class: 'mono text-[11px] text-slate-500 max-w-[280px] truncate', title: JSON.stringify(p.attrs || {}) }, p.attrs ? JSON.stringify(p.attrs) : ''))))))) : null,
      writes.length ? card(`Writes (${writes.length})`, h('div', { class: 'table-wrap max-h-[360px]' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Target', 'Device', 'Value', 'Priority', 'Outcome'].map((c) => h('th', null, c)))),
        h('tbody', null, writes.map((w) => h('tr', null,
          h('td', { class: 'mono text-xs' }, w.target || w.point?.name || w.uuid || ''),
          h('td', { class: 'mono text-xs' }, w.device || ''),
          h('td', { class: 'mono text-xs' }, w.relinquish ? badge('relinquish', 'info') : JSON.stringify(w.value)),
          h('td', { class: 'text-xs' }, w.priority ?? ''),
          h('td', { class: 'text-xs' }, w.refused || w.error ? badge(w.refused || w.error, 'error') : badge(w.value_state || 'would write', 'ok')))))))) : null);
  }

  function inboundCard() {
    let topicIn;
    let payloadIn;
    return card('Inbound dry-run', h('div', { class: 'space-y-3' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Topic'),
        topicIn = h('input', { class: 'input mono', value: s.inTopic, placeholder: 'site/hvac/03/ahu-1003001/config', onInput: (e) => { s.inTopic = e.target.value; } })),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Payload'),
        payloadIn = h('textarea', { class: 'input mono', rows: 8, spellcheck: 'false', placeholder: '{"pointset": {"points": {"zone_air_temperature_setpoint": {"value": 21.5}}}}', onInput: (e) => { s.inPayload = e.target.value; } }, s.inPayload),
        h('span', { class: 'field-hint' }, 'JSON is encoded with the route codec. For binary codecs (Sparkplug), paste the canonical tree as JSON, or "base64:<bytes>".')),
      h('div', { class: 'flex gap-2 items-center' },
        button('Dry-run', { variant: 'primary', iconName: 'play', onClick: (e) => dryRun(e.currentTarget, topicIn.value, payloadIn.value) }),
        h('span', { class: 'text-xs text-slate-500' }, 'Shows the resulting point updates and writes. Nothing is written to NF.')),
      inEl = h('div')), { subtitle: 'Paste a message as if received from the broker' });
  }

  async function dryRun(btn, topic, payload) {
    if (!topic.trim()) { s.inResult = { error: 'Enter a topic' }; return drawIn(); }
    let p = payload;
    const b64 = /^\s*base64:/.test(p);
    if (!b64 && p.trim()) { try { p = JSON.parse(p); } catch { /* text payload */ } }
    s.inRunning = true;
    drawIn();
    await busy(btn, async () => {
      try {
        const inbound = b64 ? { topic, payload_b64: payload.replace(/^\s*base64:/, '').trim() } : { topic, payload: p };
        s.inResult = await ctx.api.admin('preview', { integration: s.selected, inbound }, { timeoutMs: 60_000 });
      } catch (e) { s.inResult = { error: e.message }; }
    });
    s.inRunning = false;
    drawIn();
  }

  function drawIn() {
    if (!inEl) return;
    if (s.inRunning) return mount(inEl, spinner('Running…'));
    const r = s.inResult;
    if (!r) return mount(inEl);
    if (r.error) return mount(inEl, errorBox(typeof r.error === 'string' ? r.error : JSON.stringify(r.error)));
    const matched = r.routes || r.matched;
    mount(inEl,
      matched ? h('div', { class: 'text-xs text-slate-600' }, 'Matched routes: ', matched.length ? matched.map((m) => badge(typeof m === 'string' ? m : m.name, 'purple')) : h('b', null, 'none')) : null,
      issueList(r.issues || r.errors),
      !(r.points?.length || r.writes?.length) ? callout('info', 'No point updates or writes resulted from this message.') : resultTables(r),
      r.publishes?.length ? h('div', { class: 'text-xs text-slate-600 mt-2' }, `${r.publishes.length} reply message(s) would be published (e.g. state/ack).`) : null);
  }

  async function loadRoutes(it) {
    if (!it || it._routes) return;
    try {
      const protos = await ctx.data.protocols();
      const entry = protos.find((p) => p.id === (it.protocol?.id || it.protocol));
      const d = entry && await ctx.store.protocolDetail(entry);
      const role = d?.definition?.roles?.[it.role];
      it._routes = (role?.outbound || []).map((r) => r.name).filter(Boolean);
    } catch { it._routes = []; }
  }

  async function draw() {
    const it = current();
    if (!it) {
      mount(root, emptyState({ iconName: 'eye', title: 'Nothing to preview', body: 'Create an integration first. Preview renders every outbound topic and payload from live values without publishing.', action: button('Go to Integrations', { variant: 'primary', onClick: () => ctx.navigate('integrations') }) }));
      return;
    }
    await loadRoutes(it);
    outEl = h('div');
    mount(root, h('div', { class: 'preview-grid' },
      h('div', { class: 'space-y-3 min-w-0' }, controls(), outEl),
      h('div', { class: 'min-w-0' }, inboundCard())));
    drawOut();
    drawIn();
  }

  return {
    isDirty: () => false,
    async mount(el, params) {
      root = el;
      mount(root, spinner());
      const ints = await ctx.data.integrations();
      s.integrations = ints.items;
      s.selected = params[0] && s.integrations.some((i) => i.id === params[0]) ? params[0] : s.integrations[0]?.id || null;
      await draw();
    },
    async setParams(params) {
      if (params[0] && params[0] !== s.selected) {
        s.selected = params[0];
        s.result = null;
        s.inResult = null;
        s.device = '';
        s.route = '';
        await draw();
      }
    },
    unmount() {},
  };
}
