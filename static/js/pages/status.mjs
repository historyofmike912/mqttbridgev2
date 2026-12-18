// Status tab: connections, integrations, recent messages, writeback audit. Auto-refresh every 5 s while visible.

import { h, mount, button, badge, emptyState, spinner, errorBox, card, toggle } from '../ui.mjs';
import { normaliseStatus, stateLevel, valueStateLevel } from '../lib/status.mjs';
import { relTime, fmtTime, fmtNumber, fmtBytes, expiryStatus, prettyPayload } from '../lib/format.mjs';
import { topicFilterMatches, abbreviateTopic } from '../lib/topic.mjs';
import { providerLabel } from '../lib/providers.mjs';

const REFRESH_MS = 5000;

export function create(ctx) {
  const s = { data: null, error: null, at: 0, auto: true, topicFilter: '', dir: 'all', auditFilter: '', expanded: new Set() };
  let root;
  let timer = null;
  let inflight = false;
  let els = {};

  async function refresh() {
    if (inflight) return;
    inflight = true;
    try {
      const raw = await ctx.api.admin('status', { messages: 200, audit: 200 }, { timeoutMs: 15_000 });
      s.data = normaliseStatus(raw);
      s.error = null;
      s.at = Date.now();
    } catch (e) {
      s.error = e.message;
    }
    inflight = false;
    draw();
  }

  function schedule() {
    clearTimeout(timer);
    if (!s.auto) return;
    timer = setTimeout(async () => {
      if (document.visibilityState === 'visible') await refresh();
      schedule();
    }, REFRESH_MS);
  }

  const onVisible = () => { if (document.visibilityState === 'visible' && s.auto && Date.now() - s.at > REFRESH_MS) refresh(); };

  function shell() {
    els = {
      meta: h('span', { class: 'text-xs text-slate-500' }),
      error: h('div'),
      conns: h('div'),
      ints: h('div'),
      msgs: h('div'),
      audit: h('div'),
    };
    mount(root, h('div', { class: 'space-y-4' },
      h('div', { class: 'flex items-center justify-between gap-2 flex-wrap' },
        h('div', { class: 'flex items-center gap-3' }, h('h2', { class: 'text-lg font-semibold text-slate-900' }, 'Runtime status'), els.meta),
        h('div', { class: 'flex items-center gap-3' },
          toggle(s.auto, (c) => { s.auto = c; schedule(); }, { label: 'Auto-refresh (5 s)' }),
          button('Refresh', { size: 'sm', iconName: 'refresh', onClick: refresh }))),
      els.error,
      card('Connections', els.conns),
      card('Integrations', els.ints),
      card('Recent messages', els.msgs, {
        actions: [
          h('select', { class: 'input w-28', onChange: (e) => { s.dir = e.target.value; drawMsgs(); } },
            [['all', 'All'], ['in', 'Inbound'], ['out', 'Outbound']].map(([v, l]) => h('option', { value: v, selected: s.dir === v }, l))),
          h('input', { class: 'input w-64 mono', placeholder: 'Topic filter (substring or a/+/#)', value: s.topicFilter, onInput: (e) => { s.topicFilter = e.target.value; drawMsgs(); } }),
        ],
      }),
      card('Writeback audit', els.audit, {
        subtitle: 'Inbound MQTT writes and their value_state',
        actions: h('input', { class: 'input w-56', placeholder: 'Filter point / device', value: s.auditFilter, onInput: (e) => { s.auditFilter = e.target.value; drawAudit(); } }),
      })));
  }

  function draw() {
    if (!els.conns) return;
    els.meta.textContent = s.at ? `updated ${fmtTime(s.at).slice(11)}` : '';
    mount(els.error, s.error ? errorBox(`Status unavailable: ${s.error}`) : null);
    if (!s.data) {
      if (!s.error) mount(els.conns, spinner());
      return;
    }
    drawConns();
    drawInts();
    drawMsgs();
    drawAudit();
  }

  function drawConns() {
    const list = s.data.connections;
    mount(els.conns, list.length === 0 ? h('div', { class: 'text-sm text-slate-500' }, 'No active connections. Connections start when an enabled integration uses them.')
      : h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Connection', 'State', 'Since', 'Msgs in', 'Msgs out', 'Errors', 'Credential expiry', 'Last error'].map((c) => h('th', null, c)))),
        h('tbody', null, list.map((c) => {
          const exp = expiryStatus(c.credentialExpiresAt);
          return h('tr', null,
            h('td', null, h('a', { href: `#/connections/${encodeURIComponent(c.id)}`, class: 'link font-medium' }, c.name || c.id), c.provider ? h('div', { class: 'text-xs text-slate-500' }, providerLabel(c.provider)) : null),
            h('td', null, badge(c.state, stateLevel(c.state), c.reason || '')),
            h('td', { class: 'text-xs text-slate-600', title: fmtTime(c.since) }, relTime(c.since)),
            h('td', { class: 'num' }, fmtNumber(c.received)),
            h('td', { class: 'num' }, fmtNumber(c.sent)),
            h('td', { class: `num ${c.errors ? 'text-red-700' : ''}` }, fmtNumber(c.errors)),
            h('td', null, exp.level === 'none' ? h('span', { class: 'text-slate-400 text-xs' }, '—') : badge(exp.text, exp.level === 'ok' ? 'muted' : exp.level === 'warn' ? 'warn' : 'error', fmtTime(c.credentialExpiresAt))),
            h('td', { class: 'text-xs text-red-700 max-w-[260px] truncate', title: c.lastError || c.reason || '' }, c.lastError || (stateLevel(c.state) === 'error' ? c.reason : '') || ''));
        })))));
  }

  function drawInts() {
    const list = s.data.integrations;
    mount(els.ints, list.length === 0 ? h('div', { class: 'text-sm text-slate-500' }, 'No integrations are running.')
      : h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Integration', 'State', 'Protocol / role', 'Points', 'Last publish', 'Last inbound', 'Errors', 'Last error'].map((c) => h('th', null, c)))),
        h('tbody', null, list.map((i) => h('tr', null,
          h('td', null, h('a', { href: `#/integrations/${encodeURIComponent(i.id)}`, class: 'link font-medium' }, i.name || i.id)),
          h('td', null, badge(i.state, stateLevel(i.state))),
          h('td', { class: 'text-xs' }, [i.protocol, i.role].filter(Boolean).join(' · ')),
          h('td', { class: 'num' }, fmtNumber(i.points)),
          h('td', { class: 'text-xs text-slate-600', title: fmtTime(i.lastPublish) }, relTime(i.lastPublish)),
          h('td', { class: 'text-xs text-slate-600', title: fmtTime(i.lastInbound) }, relTime(i.lastInbound)),
          h('td', { class: `num ${i.errors ? 'text-red-700' : ''}` }, fmtNumber(i.errors)),
          h('td', { class: 'text-xs text-red-700 max-w-[260px] truncate', title: i.lastError || '' }, i.lastError || '')))))));
  }

  function drawMsgs() {
    if (!s.data) return;
    const all = s.data.messages;
    const rows = all.filter((m) => (s.dir === 'all' || m.dir === s.dir) && topicFilterMatches(s.topicFilter, m.topic));
    mount(els.msgs, all.length === 0
      ? emptyState({ iconName: 'send', title: 'No recent messages', body: 'The engine keeps a ring buffer of recent MQTT traffic. It is empty until something is published or received.' })
      : h('div', null,
        h('div', { class: 'text-xs text-slate-500 mb-1' }, `${rows.length} of ${all.length}`),
        h('div', { class: 'table-wrap max-h-[420px]' }, h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, ['Time', '', 'Topic', 'Integration', 'Size', ''].map((c) => h('th', null, c)))),
          h('tbody', null, rows.slice(0, 500).map((m, idx) => {
            const key = `${m.ts}|${m.topic}|${idx}`;
            const open = s.expanded.has(key);
            return [
              h('tr', { class: m.error ? 'row-error' : '' },
                h('td', { class: 'text-xs text-slate-500 whitespace-nowrap', title: fmtTime(m.ts) }, fmtTime(m.ts).slice(11)),
                h('td', null, badge(m.dir === 'in' ? 'IN' : 'OUT', m.dir === 'in' ? 'info' : 'purple')),
                h('td', { class: 'mono text-xs', title: m.topic }, abbreviateTopic(m.topic, 80), m.error ? h('div', { class: 'text-red-700' }, m.error) : null),
                h('td', { class: 'text-xs' }, m.integration || m.connection || ''),
                h('td', { class: 'text-xs text-slate-500 whitespace-nowrap' }, m.bytes !== undefined ? fmtBytes(m.bytes) : ''),
                h('td', null, m.payload !== undefined ? button('', { size: 'sm', variant: 'ghost', iconName: 'chevron', title: 'Payload', cls: open ? 'rot-90' : '', onClick: () => { if (open) s.expanded.delete(key); else s.expanded.add(key); drawMsgs(); } }) : null)),
              open ? h('tr', null, h('td', { colspan: 6 }, h('pre', { class: 'code text-xs max-h-64' }, prettyPayload(m.payload)))) : null,
            ];
          }))))));
  }

  function drawAudit() {
    if (!s.data) return;
    const q = s.auditFilter.toLowerCase();
    const all = s.data.audit;
    const rows = all.filter((w) => !q || `${w.point} ${w.device} ${w.integration} ${w.uuid}`.toLowerCase().includes(q));
    mount(els.audit, all.length === 0
      ? h('div', { class: 'text-sm text-slate-500' }, 'No inbound writes yet.')
      : h('div', { class: 'table-wrap max-h-[420px]' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Time', 'Integration', 'Device', 'Point', 'Value', 'Priority', 'value_state', 'Detail'].map((c) => h('th', null, c)))),
        h('tbody', null, rows.slice(0, 500).map((w) => h('tr', null,
          h('td', { class: 'text-xs text-slate-500 whitespace-nowrap', title: fmtTime(w.ts) }, relTime(w.ts)),
          h('td', { class: 'text-xs' }, w.integration || ''),
          h('td', { class: 'mono text-xs' }, w.device || ''),
          h('td', { class: 'mono text-xs', title: w.uuid || '' }, w.point || w.uuid || ''),
          h('td', { class: 'mono text-xs' }, w.value === null ? h('span', { class: 'text-slate-400' }, 'relinquish') : w.value === undefined ? '' : JSON.stringify(w.value)),
          h('td', { class: 'num' }, w.priority ?? ''),
          h('td', null, w.value_state ? badge(w.value_state, valueStateLevel(w.value_state)) : ''),
          h('td', { class: 'text-xs text-slate-600 max-w-[420px] truncate', title: w.message || '' }, w.message || '')))))));
  }

  return {
    isDirty: () => false,
    async mount(el) {
      root = el;
      shell();
      draw();
      document.addEventListener('visibilitychange', onVisible);
      await refresh();
      schedule();
    },
    unmount() {
      clearTimeout(timer);
      timer = null;
      s.auto = false;
      document.removeEventListener('visibilitychange', onVisible);
    },
  };
}
