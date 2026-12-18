// Tiny DOM toolkit: hyperscript, icons, toasts, dialogs, badges. No framework.

/**
 * h('div', {class: 'x', onClick: fn, disabled: true}, 'text', [children…])
 * Props: class, style (string|object), on<Event>, dataset, value, checked, html (trusted markup only), ref(fn).
 */
export function h(tag, props, ...children) {
  const el = tag.startsWith('svg:') ? document.createElementNS('http://www.w3.org/2000/svg', tag.slice(4)) : document.createElement(tag);
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'ref') v(el);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function mount(el, ...children) { clear(el); append(el, children); return el; }

// ---------------------------------------------------------------- icons (lucide-style, 24 viewBox)

const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
  upload: '<path d="M12 15V3M7 8l5-5 5 5M5 21h14"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  alert: '<path d="M12 3l10 18H2zM12 10v5M12 18h.01"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>',
  plug: '<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>',
  link: '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
  file: '<path d="M14 3H6v18h12V7zM14 3v4h4"/>',
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  save: '<path d="M5 3h11l5 5v13H3V3zM7 3v6h8M7 21v-7h10v7"/>',
  beaker: '<path d="M9 3h6M10 3v6L4 20h16L14 9V3"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5zM3 13l9 5 9-5"/>',
  send: '<path d="M22 2L11 13M22 2l-7 20-4-9-9-4z"/>',
  code: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
};

export function icon(name, cls = 'w-4 h-4') {
  return h('span', {
    class: `inline-flex shrink-0 ${cls}`,
    'aria-hidden': 'true',
    html: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="100%" height="100%">${ICONS[name] || ''}</svg>`,
  });
}

/** Brand mark: a hub node with three branching topic lines. */
export function logoMark(cls = 'w-7 h-7') {
  return h('span', {
    class: `inline-flex shrink-0 ${cls}`,
    html: `<svg viewBox="0 0 32 32" width="100%" height="100%" aria-label="nf-mqtt-bridge">
      <rect width="32" height="32" rx="7" fill="#20144C"/>
      <path d="M11 16h5l5-7h4M16 16h9M16 16l5 7h4" stroke="#ABDFE7" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="10" cy="16" r="4" fill="#605AEA" stroke="#fff" stroke-width="1.5"/>
      <circle cx="25.5" cy="9" r="2" fill="#fff"/><circle cx="25.5" cy="16" r="2" fill="#fff"/><circle cx="25.5" cy="23" r="2" fill="#fff"/>
    </svg>`,
  });
}

// ---------------------------------------------------------------- primitives

export function button(label, { variant = 'secondary', size = 'md', iconName, onClick, disabled, title, type = 'button', cls = '' } = {}) {
  return h('button', { type, class: `btn btn-${variant} btn-${size} ${cls}`, onClick, disabled, title },
    iconName ? icon(iconName, size === 'sm' ? 'w-3.5 h-3.5' : 'w-4 h-4') : null,
    label ? h('span', null, label) : null);
}

/** Run an async action with the button in a busy state. */
export async function busy(btn, fn) {
  if (btn) { btn.disabled = true; btn.classList.add('is-busy'); }
  try { return await fn(); } finally { if (btn) { btn.disabled = false; btn.classList.remove('is-busy'); } }
}

export function badge(text, level = 'muted', title) {
  return h('span', { class: `badge badge-${level}`, title }, text);
}

export function dot(level) { return h('span', { class: `dot dot-${level}` }); }

export function emptyState({ title, body, action, iconName = 'layers' }) {
  return h('div', { class: 'empty' },
    h('div', { class: 'empty-icon' }, icon(iconName, 'w-6 h-6')),
    h('div', { class: 'font-semibold text-slate-800' }, title),
    body ? h('div', { class: 'text-sm text-slate-500 max-w-md text-center' }, body) : null,
    action || null);
}

export function spinner(label = 'Loading…') {
  return h('div', { class: 'flex items-center gap-2 text-sm text-slate-500 p-6' }, h('span', { class: 'spin' }), label);
}

export function errorBox(message, extra) {
  return h('div', { class: 'callout callout-error' }, icon('alert', 'w-4 h-4 mt-0.5'), h('div', { class: 'min-w-0' }, h('div', { class: 'break-words' }, message), extra || null));
}

export function callout(level, ...children) {
  return h('div', { class: `callout callout-${level}` }, icon(level === 'info' ? 'eye' : 'alert', 'w-4 h-4 mt-0.5'), h('div', { class: 'min-w-0' }, ...children));
}

export function field(label, control, { hint, error, required, locked, lockReason, cls = '' } = {}) {
  return h('label', { class: `field ${locked ? 'is-locked' : ''} ${cls}` },
    h('span', { class: 'field-label' }, label, required ? h('span', { class: 'text-red-600 ml-0.5' }, '*') : null,
      locked ? h('span', { class: 'lock-chip', title: lockReason }, icon('lock', 'w-3 h-3'), 'locked') : null),
    control,
    locked && lockReason ? h('span', { class: 'field-hint text-amber-700' }, lockReason) : null,
    hint ? h('span', { class: 'field-hint' }, hint) : null,
    error ? h('span', { class: 'field-error' }, error) : null);
}

export function toggle(checked, onChange, { label, disabled, title } = {}) {
  const input = h('input', { type: 'checkbox', class: 'sr-only peer', checked, disabled, onChange: (e) => onChange(e.target.checked) });
  return h('label', { class: `toggle ${disabled ? 'opacity-60' : ''}`, title },
    input, h('span', { class: 'toggle-track' }, h('span', { class: 'toggle-thumb' })),
    label ? h('span', { class: 'text-sm text-slate-700' }, label) : null);
}

export function select(options, value, onChange, attrs = {}) {
  return h('select', { class: 'input', ...attrs, onChange: (e) => onChange(e.target.value) },
    options.map((o) => {
      const opt = typeof o === 'object' ? o : { value: o, label: String(o) };
      return h('option', { value: opt.value, selected: String(opt.value) === String(value ?? ''), disabled: opt.disabled }, opt.label);
    }));
}

export function card(title, body, { actions, cls = '', subtitle } = {}) {
  return h('section', { class: `card ${cls}` },
    title || actions ? h('div', { class: 'card-head' },
      h('div', { class: 'min-w-0' }, h('h3', { class: 'card-title' }, title), subtitle ? h('div', { class: 'text-xs text-slate-500 mt-0.5' }, subtitle) : null),
      actions ? h('div', { class: 'flex items-center gap-2 flex-wrap' }, actions) : null) : null,
    h('div', { class: 'card-body' }, body));
}

export function pre(html, cls = '') {
  return h('pre', { class: `code ${cls}`, html });
}

// ---------------------------------------------------------------- toasts

let toastHost = null;
export function toast(message, level = 'info', { timeout } = {}) {
  if (!toastHost) {
    toastHost = h('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(toastHost);
  }
  const t = h('div', { class: `toast toast-${level}` },
    icon(level === 'success' ? 'check' : level === 'error' ? 'alert' : 'eye', 'w-4 h-4 mt-0.5'),
    h('div', { class: 'flex-1 min-w-0 break-words' }, message),
    h('button', { class: 'toast-x', onClick: () => t.remove(), 'aria-label': 'Dismiss' }, icon('x', 'w-3.5 h-3.5')));
  toastHost.appendChild(t);
  const ms = timeout ?? (level === 'error' ? 9000 : 3500);
  if (ms > 0) setTimeout(() => t.remove(), ms);
  return t;
}

// ---------------------------------------------------------------- dialogs

/**
 * Modal dialog. Resolves with the value passed to close(), or undefined when dismissed.
 * @param {{title: string, body: Node|((close: Function) => Node), actions?: (close) => Node[], wide?: boolean}} o
 */
export function modal({ title, body, actions, wide = false }) {
  return new Promise((resolve) => {
    let done = false;
    const close = (v) => { if (done) return; done = true; overlay.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(undefined); };
    const content = typeof body === 'function' ? body(close) : body;
    const overlay = h('div', { class: 'modal-overlay', onMousedown: (e) => { if (e.target === overlay) close(undefined); } },
      h('div', { class: `modal ${wide ? 'modal-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { class: 'modal-head' }, h('h2', { class: 'text-base font-semibold text-slate-900' }, title),
          h('button', { class: 'btn btn-ghost btn-sm', onClick: () => close(undefined), 'aria-label': 'Close' }, icon('x'))),
        h('div', { class: 'modal-body' }, content),
        actions ? h('div', { class: 'modal-foot' }, actions(close)) : null));
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    const focusable = overlay.querySelector('input, textarea, select, button.btn-primary, button.btn-danger');
    if (focusable) setTimeout(() => focusable.focus(), 0);
  });
}

/** Confirmation dialog. With `typeToConfirm`, the user must type that text to enable the action. */
export function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false, typeToConfirm }) {
  let ok;
  let input;
  return modal({
    title,
    body: h('div', { class: 'space-y-3 text-sm text-slate-700' },
      typeof message === 'string' ? h('p', null, message) : message,
      typeToConfirm ? h('div', { class: 'space-y-1' },
        h('div', { class: 'text-xs text-slate-500' }, 'Type ', h('code', { class: 'kbd' }, typeToConfirm), ' to confirm'),
        input = h('input', { class: 'input', onInput: () => { ok.disabled = input.value !== typeToConfirm; } })) : null),
    actions: (close) => [
      button('Cancel', { onClick: () => close(false) }),
      ok = button(confirmLabel, { variant: danger ? 'danger' : 'primary', onClick: () => close(true), disabled: !!typeToConfirm }),
    ],
  }).then((v) => v === true);
}

/** Prompt for a single value. */
export function promptDialog({ title, label, value = '', placeholder, hint, validate, confirmLabel = 'OK' }) {
  let input;
  let err;
  return modal({
    title,
    body: h('div', { class: 'space-y-2' },
      field(label, input = h('input', { class: 'input', value, placeholder }), { hint }),
      err = h('div', { class: 'field-error' })),
    actions: (close) => {
      const submit = () => {
        const msg = validate ? validate(input.value) : null;
        if (msg) { err.textContent = msg; return; }
        close(input.value);
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
      return [button('Cancel', { onClick: () => close(undefined) }), button(confirmLabel, { variant: 'primary', onClick: submit })];
    },
  });
}

// ---------------------------------------------------------------- files

export function download(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Open a file picker and resolve with {name, text}, or null if cancelled. */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, class: 'hidden' });
    input.addEventListener('change', async () => {
      const f = input.files && input.files[0];
      input.remove();
      if (!f) return resolve(null);
      resolve({ name: f.name, text: await f.text(), size: f.size });
    });
    document.body.appendChild(input);
    input.click();
  });
}

/** Base64 of an ArrayBuffer (chunked, so large files do not overflow the argument list). */
export function bytesToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Like pickFile, for several files at once: resolves to [{name, text, size}] (empty when
 * cancelled). Binary spreadsheets (.xlsx) come as {name, base64, size} instead of text.
 */
export function pickFiles(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple: true, class: 'hidden' });
    input.addEventListener('change', async () => {
      const files = [...(input.files || [])];
      input.remove();
      resolve(await Promise.all(files.map(async (f) => (/\.xlsx$/i.test(f.name)
        ? { name: f.name, base64: bytesToBase64(await f.arrayBuffer()), size: f.size }
        : { name: f.name, text: await f.text(), size: f.size }))));
    });
    document.body.appendChild(input);
    input.click();
  });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied', 'success'); } catch { toast('Copy failed', 'error'); }
}
