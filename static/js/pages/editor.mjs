// Editor tab: write or change a protocol definition (YAML) and see, as you type, whether it is
// valid, whether its fixtures pass and what each fixture publishes or writes. Nothing reaches the
// engine until "Save to library" (admin import-protocol). The check is admin `check-draft`.
//
// The draft is kept in this browser (localStorage), so leaving the tab or reloading keeps it.

import { h, mount, button, badge, callout, toast, modal, confirmDialog, busy, icon, download, spinner, pre } from '../ui.mjs';
import { highlightYaml, highlightJson, escapeHtml } from '../lib/yaml-highlight.mjs';
import {
  BLANK_DRAFT, copyId, draftFileName, indentLines, lineAt, lineMarks, newLineIndent, offsetOfLine, outputSections, problemsOf,
  renameCopy, saveBlocker, summarize,
} from '../lib/editor.mjs';

const STORAGE_KEY = 'nf-mqtt-bridge:editor-draft:v1';
const CHECK_DELAY_MS = 700;

function loadStored() {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    return v && typeof v.text === 'string' ? v : null;
  } catch {
    return null;
  }
}

function store(draft) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(draft)); } catch { /* private mode: the draft lives in memory */ }
}

export function create(ctx) {
  const stored = loadStored();
  const s = {
    text: stored?.text ?? '',
    base: stored?.base ?? '', // text when opened or last saved; text !== base means unsaved changes
    origin: stored?.origin ?? null, // {id, version, source} it was opened from, or null
    result: null,
    checkedText: null,
    checkError: null,
    checking: false,
    tab: 'problems',
    openFixture: null,
  };
  let seq = 0;
  let timer = null;
  let ta;
  let hl;
  let gutter;
  let scroller;
  let titleEl;
  let statusEl;
  let resultsEl;
  let saveBtn;

  // ------------------------------------------------------------ the code editor

  function persist() {
    store({ text: s.text, base: s.base, origin: s.origin, at: Date.now() });
  }

  function renderCode() {
    const marks = lineMarks(s.checkedText === s.text ? s.result : null);
    const lines = highlightYaml(s.text).split('\n');
    hl.innerHTML = lines.map((l, i) => `<div class="ed-line${marks.has(i + 1) ? ` is-${marks.get(i + 1)}` : ''}">${l || ' '}</div>`).join('');
    gutter.innerHTML = lines.map((_, i) => {
      const m = marks.get(i + 1);
      return `<div class="ed-no${m ? ` is-${m}` : ''}">${i + 1}</div>`;
    }).join('');
  }

  let charWidth = 0;
  /** Keep the caret in view: the textarea never scrolls itself, the surrounding box does. */
  function followCaret() {
    if (!ta || document.activeElement !== ta) return;
    ta.scrollTop = 0;
    ta.scrollLeft = 0;
    const pos = ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd;
    const line = lineAt(s.text, pos);
    const col = pos - (s.text.lastIndexOf('\n', pos - 1) + 1);
    if (!charWidth) {
      const probe = h('span', { class: 'ed-probe' }, 'x'.repeat(100));
      hl.appendChild(probe);
      charWidth = probe.getBoundingClientRect().width / 100 || 7.5;
      probe.remove();
    }
    const top = 8 + (line - 1) * 20;
    if (top < scroller.scrollTop) scroller.scrollTop = top - 8;
    else if (top + 28 > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = top + 28 - scroller.clientHeight;
    const gw = gutter.offsetWidth;
    const x = gw + 12 + col * charWidth;
    if (x < scroller.scrollLeft + gw + 12) scroller.scrollLeft = Math.max(0, x - gw - 24);
    else if (x + 24 > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = x + 24 - scroller.clientWidth;
  }

  let raf = 0;
  function onInput() {
    s.text = ta.value;
    persist();
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderCode(); renderHead(); followCaret(); });
    scheduleCheck();
  }

  /** Replace a range keeping the browser's undo history where it can. */
  function replaceRange(from, to, str, selStart, selEnd) {
    ta.focus();
    ta.setSelectionRange(from, to);
    let ok = false;
    try { ok = document.execCommand('insertText', false, str); } catch { ok = false; }
    if (!ok || ta.value.slice(from, from + str.length) !== str) ta.setRangeText(str, from, to, 'end');
    ta.setSelectionRange(selStart ?? from + str.length, selEnd ?? selStart ?? from + str.length);
    onInput();
  }

  function onKeyDown(e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save(saveBtn);
      return;
    }
    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b, value } = ta;
      if (a === b && !e.shiftKey) return replaceRange(a, b, '  ');
      const from = value.lastIndexOf('\n', a - 1) + 1;
      const r = indentLines(value, a, b, e.shiftKey);
      const toNl = value.indexOf('\n', b > a && value[b - 1] === '\n' ? b - 1 : b);
      const to = toNl < 0 ? value.length : toNl;
      const block = r.text.slice(from, r.text.length - (value.length - to));
      return replaceRange(from, to, block, r.start, r.end);
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
      const { selectionStart: a, selectionEnd: b, value } = ta;
      const lineStart = value.lastIndexOf('\n', a - 1) + 1;
      const indent = newLineIndent(value.slice(lineStart, a));
      if (!indent) return;
      e.preventDefault();
      replaceRange(a, b, `\n${indent}`);
    }
  }

  /** Put the caret at the start of a line's text, scroll it into view and flash it. */
  function goToLine(line) {
    if (!line) return;
    const off = offsetOfLine(s.text, line);
    const indent = (s.text.slice(off).match(/^[ \t]*/) || [''])[0].length;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(off + indent, off + indent);
    const row = hl.children[line - 1];
    if (row) {
      const top = row.offsetTop - scroller.clientHeight / 3;
      scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      row.classList.add('is-flash');
      setTimeout(() => row.classList.remove('is-flash'), 1200);
    }
  }

  function codeEditor() {
    ta = h('textarea', {
      class: 'ed-ta', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'off', 'aria-label': 'Protocol definition (YAML)',
      placeholder: 'Paste a protocol definition here, or click New to start from a template.',
      onInput, onKeydown: onKeyDown, onKeyup: (e) => { if (e.key.startsWith('Arrow') || ['Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) followCaret(); }, onClick: followCaret,
    });
    ta.value = s.text;
    hl = h('div', { class: 'ed-hl', 'aria-hidden': 'true' });
    gutter = h('div', { class: 'ed-gutter', 'aria-hidden': 'true' });
    scroller = h('div', { class: 'ed' }, h('div', { class: 'ed-inner' }, gutter, h('div', { class: 'ed-code' }, hl, ta)));
    renderCode();
    return scroller;
  }

  // ------------------------------------------------------------ checking

  function scheduleCheck(delay = CHECK_DELAY_MS) {
    clearTimeout(timer);
    timer = setTimeout(runCheck, delay);
    renderStatus();
  }

  async function runCheck() {
    clearTimeout(timer);
    const text = s.text;
    if (!text.trim()) {
      s.result = null;
      s.checkedText = text;
      s.checkError = null;
      renderAll();
      return;
    }
    const my = ++seq;
    s.checking = true;
    renderStatus();
    try {
      const r = await ctx.api.admin('check-draft', { content: text }, { timeoutMs: 60_000 });
      if (my !== seq) return;
      s.result = r;
      s.checkedText = text;
      s.checkError = null;
    } catch (e) {
      if (my !== seq) return;
      s.checkError = e.message;
    } finally {
      if (my === seq) s.checking = false;
    }
    renderAll();
  }

  /** Resolves once the current text has been checked. */
  async function checkedNow() {
    if (s.checkedText === s.text && !s.checking) return s.result;
    await runCheck();
    return s.checkedText === s.text ? s.result : null;
  }

  // ------------------------------------------------------------ header + status

  function draftTitle() {
    const m = s.result?.metadata;
    const name = m?.name || (s.text.match(/^\s+name:\s*"?([^"\n#]+)"?/m) || [])[1];
    return name ? String(name).trim() : 'Untitled draft';
  }

  function renderHead() {
    if (!titleEl) return;
    const m = s.result?.metadata || {};
    const changed = s.text !== s.base;
    mount(titleEl,
      h('div', { class: 'flex items-center gap-2 flex-wrap' },
        h('h2', { class: 'text-lg font-semibold text-slate-900 truncate' }, draftTitle()),
        m.id ? h('span', { class: 'mono text-xs text-slate-500' }, `${m.id} ${m.version ?? ''}`) : null,
        changed ? badge('unsaved', 'warn', 'Changes since it was opened or last saved') : s.origin?.source === 'local' ? badge('saved', 'ok') : null),
      h('div', { class: 'text-xs text-slate-500 mt-1' },
        s.origin ? (s.origin.source === 'local' ? `Saved in the library as ${s.origin.id} ${s.origin.version || ''}. ` : `Started from ${s.origin.source} ${s.origin.id} ${s.origin.version || ''}. `) : '',
        'Kept in this browser until you save it to the library.'));
  }

  function renderStatus() {
    if (!statusEl) return;
    const stale = s.checkedText !== s.text;
    let el;
    if (s.checkError) el = badge('check failed', 'error', s.checkError);
    else if (s.checking || (stale && s.text.trim())) el = h('span', { class: 'badge badge-muted' }, h('span', { class: 'ed-spin' }), 'Checking…');
    else {
      const sum = summarize(s.result);
      el = badge(sum.text, sum.level);
    }
    mount(statusEl, el);
    if (saveBtn) saveBtn.disabled = !s.text.trim();
  }

  // ------------------------------------------------------------ results

  function tabButton(id, label, count, level) {
    return h('button', { class: `subtab ${s.tab === id ? 'is-active' : ''}`, onClick: () => { s.tab = id; renderResults(); } },
      label, count !== undefined ? h('span', { class: `count ${level ? `count-${level}` : ''}` }, String(count)) : null);
  }

  function lineLink(line) {
    return line ? h('button', { class: 'ed-linelink', title: 'Show in the editor', onClick: () => goToLine(line) }, `line ${line}`) : null;
  }

  function renderResults() {
    if (!resultsEl) return;
    const r = s.result;
    const probs = problemsOf(r);
    const fx = r?.fixtures || [];
    const failed = fx.filter((f) => !f.ok).length;
    const errCount = probs.filter((p) => p.level !== 'warn').length;
    const tabs = h('div', { class: 'subtabs' },
      tabButton('problems', 'Problems', probs.length, errCount ? 'error' : probs.length ? 'warn' : 'ok'),
      tabButton('fixtures', 'Fixtures', fx.length ? `${fx.length - failed}/${fx.length}` : 0, failed ? 'error' : fx.length ? 'ok' : undefined),
      tabButton('output', 'Output'));
    let body;
    if (s.checkError) body = callout('error', h('div', null, h('div', { class: 'font-medium' }, 'The check could not run.'), h('div', { class: 'text-xs mt-1' }, s.checkError)));
    else if (!s.text.trim()) body = h('div', { class: 'text-sm text-slate-500' }, 'Start from a template or a library protocol, or paste YAML on the left.');
    else if (!r) body = spinner('Checking…');
    else if (s.tab === 'problems') body = problemsView(probs, r);
    else if (s.tab === 'fixtures') body = fixturesView(fx, r);
    else body = outputView(fx, r);
    mount(resultsEl, tabs, h('div', { class: 'ed-results-body' }, body));
  }

  function problemsView(probs, r) {
    if (!probs.length) {
      const fx = r.fixtures || [];
      return callout('success', h('div', null, h('div', { class: 'font-medium' }, 'No problems.'),
        h('div', { class: 'text-xs mt-0.5' }, `The definition is valid${fx.length ? ` and all ${fx.length} fixtures pass` : ''}. Open Output to see what it sends.`)));
    }
    const iconFor = { error: 'x', fail: 'x', warn: 'alert' };
    return h('ul', { class: 'ed-problems' }, probs.map((p) => h('li', { class: `ed-problem is-${p.level}` },
      h('span', { class: 'ed-problem-icon' }, icon(iconFor[p.level], 'w-3.5 h-3.5')),
      h('div', { class: 'min-w-0 flex-1' },
        h('div', { class: 'text-[13px] text-slate-800 break-words' }, p.message),
        h('div', { class: 'flex items-center gap-2 mt-0.5 flex-wrap' },
          p.path ? h('code', { class: 'kbd' }, p.path) : null,
          p.fixture ? button('show', { size: 'sm', variant: 'ghost', onClick: () => { s.tab = 'fixtures'; s.openFixture = p.fixture; renderResults(); } }) : null)),
      lineLink(p.line))));
  }

  function fixturesView(fx, r) {
    if (!r.valid) return callout('info', 'Fixtures run once the definition is valid. See Problems.');
    if (!fx.length) {
      return callout('warn', h('div', null, h('div', { class: 'font-medium' }, 'No fixtures yet.'),
        h('div', { class: 'text-xs mt-0.5' }, 'Add one per route under fixtures:, with the sample messages from the spec as the expectation. See protocols/AGENTS.md §6.')));
    }
    return h('div', { class: 'space-y-2' }, fx.map((f) => {
      const why = [...(f.errors || []), ...(f.diff || [])].map((x) => (typeof x === 'string' ? x : x.message || JSON.stringify(x)));
      return h('details', { class: `fixture ${f.ok ? 'is-ok' : 'is-fail'}`, open: !f.ok || s.openFixture === f.name },
        h('summary', null,
          h('span', { class: `stage-icon ${f.ok ? 'stage-ok' : 'stage-error'}` }, icon(f.ok ? 'check' : 'x', 'w-3.5 h-3.5')),
          h('span', { class: 'font-medium text-sm' }, f.name),
          f.role ? badge(f.role, 'muted') : null,
          f.route ? h('span', { class: 'text-xs text-slate-500 mono' }, f.route) : null,
          f.inherited ? badge('inherited', 'info', 'Comes from the protocol this one extends') : null,
          h('span', { class: 'flex-1' }),
          lineLink(f.line)),
        h('div', { class: 'pt-2 space-y-2' },
          why.length ? h('ul', { class: 'issue-list' }, why.map((w) => h('li', { class: 'mono text-xs' }, w))) : h('div', { class: 'text-xs text-slate-500' }, 'Matches the expectation.'),
          outputBlocks(f.actual)));
    }));
  }

  function outputView(fx, r) {
    if (!r.valid) return callout('info', 'Output appears once the definition is valid. See Problems.');
    if (!fx.length) return callout('warn', 'Output is rendered from the fixtures\' sample data. Add a fixture to see what a route sends.');
    return h('div', { class: 'space-y-4' }, fx.map((f) => h('div', null,
      h('div', { class: 'flex items-center gap-2 mb-1.5' },
        h('span', { class: `dot dot-${f.ok ? 'ok' : 'error'}` }),
        h('span', { class: 'text-sm font-medium' }, f.name),
        f.route ? h('span', { class: 'text-xs text-slate-500 mono' }, `${f.role || ''} ${f.route}`) : null,
        h('span', { class: 'flex-1' }), lineLink(f.line)),
      outputBlocks(f.actual) || h('div', { class: 'text-xs text-slate-500' }, 'Produced nothing.'))));
  }

  function outputBlocks(actual) {
    const secs = outputSections(actual);
    if (!secs.length) return null;
    return h('div', { class: 'space-y-2' }, secs.map((sec) => h('div', { class: 'ed-out' },
      h('div', { class: 'ed-out-head' },
        h('span', { class: `mono text-xs ${sec.kind === 'message' || sec.kind === 'publish' ? 'text-slate-900 font-medium' : 'text-slate-600'} break-all` }, sec.title),
        ...sec.meta.map((m) => badge(m, m === 'invalid' ? 'error' : 'muted'))),
      sec.body !== undefined ? pre(typeof sec.body === 'string' ? escapeHtml(sec.body) : highlightJson(JSON.stringify(sec.body, null, 2)), 'text-xs ed-out-body') : null,
      (sec.issues || []).length ? h('ul', { class: 'issue-list text-xs text-red-700' }, sec.issues.map((i) => h('li', null, i.message || String(i)))) : null)));
  }

  function renderAll() {
    renderCode();
    renderHead();
    renderStatus();
    renderResults();
  }

  // ------------------------------------------------------------ open, new, save

  function setDraft(text, origin) {
    s.text = text;
    s.base = text;
    s.origin = origin;
    s.result = null;
    s.checkedText = null;
    s.checkError = null;
    s.openFixture = null;
    if (ta) ta.value = text;
    persist();
    renderAll();
    if (ta) { ta.scrollTop = 0; scroller.scrollTop = 0; }
    runCheck();
  }

  async function okToReplace() {
    if (!s.text.trim() || s.text === s.base) return true;
    return confirmDialog({ title: 'Replace the current draft?', message: 'The draft in the editor has changes that are not saved to the library. Download it first if you want to keep it.', confirmLabel: 'Replace', danger: true });
  }

  /** Open a library protocol: local ones as they are, others as a copy with their own id. */
  async function openProtocol(entry) {
    let text = await ctx.store.readProtocolSource(entry);
    let origin = { id: entry.id, version: entry.version, source: entry.source };
    if (entry.source !== 'local') {
      const list = await ctx.data.protocols().catch(() => []);
      const id = copyId(entry.id, list.map((p) => p.id));
      const renamed = renameCopy(text, id);
      if (renamed !== text) {
        text = renamed;
        toast(`Opened a copy of ${entry.id} as ${id}, so saving does not replace the ${entry.source} protocol.`, 'info', { timeout: 6000 });
      }
    }
    setDraft(text.replace(/\r\n/g, '\n'), origin);
  }

  async function newDraft() {
    let list = [];
    try { list = await ctx.data.protocols(); } catch { /* blank only */ }
    const groups = [
      ['Templates and examples', list.filter((p) => p.source === 'example')],
      ['Bundled', list.filter((p) => p.source !== 'local' && p.source !== 'example')],
      ['Saved (local)', list.filter((p) => p.source === 'local')],
    ];
    let choice = '__blank';
    const sel = h('select', { class: 'input', onChange: (e) => { choice = e.target.value; } },
      h('option', { value: '__blank' }, 'Blank: a small edge protocol with one route and one fixture'),
      groups.map(([label, items], gi) => items.length ? h('optgroup', { label }, items.map((p, i) => h('option', { value: `${gi}:${i}` }, `${p.name || p.id} (${p.id} ${p.version || ''})`))) : null));
    const go = await modal({
      title: 'New draft',
      body: h('div', { class: 'space-y-3 text-sm' },
        h('label', { class: 'block space-y-1' }, h('span', { class: 'field-label' }, 'Start from'), sel),
        h('p', { class: 'text-xs text-slate-500' }, 'A library protocol opens as a copy with its own id; the original is not changed. Writing it with an AI agent instead? Give it protocols/AGENTS.md and paste the result here to check it.')),
      actions: (close) => [button('Cancel', { onClick: () => close(false) }), button('Open', { variant: 'primary', onClick: () => close(true) })],
    });
    if (!go || !(await okToReplace())) return;
    if (choice === '__blank') return setDraft(BLANK_DRAFT, null);
    const [g, i] = choice.split(':').map(Number);
    const entry = groups[g][1][i];
    try { await openProtocol(entry); } catch (e) { toast(`Could not open ${entry.id}: ${e.message}`, 'error'); }
  }

  async function save(btn) {
    if (!s.text.trim()) return;
    await busy(btn || saveBtn, async () => {
      const r = await checkedNow();
      if (!r) { toast(s.checkError ? `The check failed: ${s.checkError}` : 'The check did not finish; try again.', 'error'); return; }
      const blocker = saveBlocker(r);
      if (blocker) { s.tab = 'problems'; renderResults(); toast(blocker, 'error'); return; }
      const filename = draftFileName(r.metadata);
      const notes = [];
      const failing = (r.fixtures || []).filter((f) => !f.ok);
      if (failing.length) notes.push(`${failing.length} fixture${failing.length > 1 ? 's' : ''} fail${failing.length > 1 ? '' : 's'} (${failing.map((f) => f.name).join(', ')}).`);
      if (!(r.fixtures || []).length) notes.push('It has no fixtures.');
      const replaces = (r.warnings || []).find((w) => w.code === 'W_REPLACES_LOCAL');
      if (replaces) notes.push(`It replaces the saved ${r.metadata.id} ${r.metadata.version}. Integrations that use it change on the next reload.`);
      if (notes.length) {
        const ok = await confirmDialog({
          title: `Save ${filename}?`,
          message: h('div', { class: 'space-y-2' }, notes.map((n) => h('p', null, n))),
          confirmLabel: 'Save anyway',
          danger: !!failing.length,
        });
        if (!ok) return;
      }
      try {
        const res = await ctx.api.admin('import-protocol', { content: s.text, filename }, { timeoutMs: 60_000 });
        if (!res || res.ok === false) throw new Error((res?.errors || []).map((e) => e.message).join('; ') || res?.error || 'import refused');
        s.base = s.text;
        s.origin = { id: r.metadata.id, version: String(r.metadata.version), source: 'local' };
        persist();
        ctx.data.protocols.invalidate();
        ctx.store.clearProtocolCache?.();
        toast(`Saved ${res.path || `local/protocols/${filename}`}. Integrations pick it up on the next reload.`, 'success', { timeout: 6000 });
        renderHead();
        runCheck(); // warnings change now that it is in the library
      } catch (e) {
        toast(`Save failed: ${e.message}`, 'error');
      }
    });
  }

  function downloadDraft() {
    const name = draftFileName(s.result?.metadata) || 'protocol-draft.yaml';
    download(name, s.text, 'application/yaml');
  }

  async function applyParams(params) {
    const [id, version, source] = params || [];
    if (!id) return;
    history.replaceState(null, '', '#/editor'); // a reload keeps the draft instead of reopening
    let list = [];
    try { list = await ctx.data.protocols(); } catch (e) { toast(`Could not load the library: ${e.message}`, 'error'); return; }
    const entry = list.find((p) => p.id === id && (!version || String(p.version) === version) && (!source || p.source === source)) || list.find((p) => p.id === id);
    if (!entry) { toast(`Protocol ${id} not found`, 'error'); return; }
    if (s.origin && s.origin.id === entry.id && String(s.origin.version) === String(entry.version) && s.origin.source === entry.source && s.text.trim()) return; // already open
    if (!(await okToReplace())) return;
    try { await openProtocol(entry); } catch (e) { toast(`Could not open ${entry.id}: ${e.message}`, 'error'); }
  }

  return {
    isDirty: () => false, // the draft is kept in this browser; leaving does not lose it
    async mount(el, params) {
      const root = el;
      titleEl = h('div', { class: 'min-w-0' });
      statusEl = h('div', { class: 'ed-status flex items-center' });
      saveBtn = button('Save to library', { variant: 'primary', iconName: 'save', onClick: (e) => save(e.currentTarget), title: 'Validate and save to local/protocols (Ctrl+S)' });
      resultsEl = h('div', { class: 'ed-results' });
      mount(root, h('div', { class: 'ed-page' },
        h('div', { class: 'editor-head' }, titleEl,
          h('div', { class: 'flex items-center gap-2 flex-wrap' },
            statusEl,
            button('New', { iconName: 'plus', onClick: newDraft, title: 'Start from a template, a library protocol or a blank draft' }),
            button('', { iconName: 'download', variant: 'ghost', onClick: downloadDraft, title: 'Download the draft as YAML' }),
            saveBtn)),
        h('div', { class: 'ed-grid' },
          h('section', { class: 'card ed-card' }, codeEditor()),
          h('section', { class: 'card ed-card ed-side' }, resultsEl))));
      renderAll();
      if (s.text.trim()) runCheck();
      await applyParams(params);
    },
    setParams: (params) => applyParams(params),
    unmount() {
      clearTimeout(timer);
      seq++;
    },
  };
}
