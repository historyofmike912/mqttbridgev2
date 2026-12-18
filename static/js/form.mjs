// Renders field descriptors (lib/schema-form.mjs) as form controls.

import { h, field, toggle, button, icon, modal, badge, pickFile } from './ui.mjs';
import { coerceInput, formatInput, validateValue, groupFields } from './lib/schema-form.mjs';
import { splitModeDuration, joinModeDuration } from './lib/integration.mjs';

/**
 * @param {object} f field descriptor
 * @param {{get: () => any, set: (v: any) => void, secret?: object, idPrefix?: string}} io
 */
export function renderField(f, io) {
  const value = f.locked && f.lockValue !== undefined ? f.lockValue : io.get();
  const disabled = !!(f.locked || f.readOnly || io.disabled);
  let errorEl;
  const showError = (msg) => { if (errorEl) errorEl.textContent = msg || ''; };
  const commit = (raw) => {
    const { value: v, error } = coerceInput(f, raw);
    if (error) { showError(error); return; }
    showError(validateValue(f, v));
    io.set(v);
  };
  let control;
  switch (f.type) {
    case 'boolean':
      control = toggle(value === undefined ? !!f.default : !!value, (c) => io.set(c), { disabled, label: value === undefined && f.default !== undefined ? `default: ${f.default}` : undefined });
      break;
    case 'enum': {
      const labels = f.enumLabels || f.enum.map(String);
      const opts = [];
      if (!f.required || value === undefined) opts.push(h('option', { value: '' }, f.default !== undefined ? `— default (${f.default}) —` : '—'));
      f.enum.forEach((e, i) => opts.push(h('option', { value: String(e), selected: value !== undefined && String(e) === String(value) }, labels[i] ?? String(e))));
      control = h('select', { class: 'input', disabled, onChange: (e) => commit(e.target.value) }, opts);
      break;
    }
    case 'multi':
    case 'string[]':
      if (f.enum) {
        const cur = new Set([].concat(value ?? f.default ?? []));
        control = h('div', { class: 'flex flex-wrap gap-3 py-1' }, f.enum.map((e) => h('label', { class: 'inline-flex items-center gap-1.5 text-sm' },
          h('input', {
            type: 'checkbox', checked: cur.has(e), disabled,
            onChange: (ev) => { if (ev.target.checked) cur.add(e); else cur.delete(e); io.set(cur.size ? f.enum.filter((x) => cur.has(x)) : undefined); },
          }), e)));
      } else {
        control = h('input', { class: 'input', value: formatInput(f, value), disabled, placeholder: 'comma separated', onChange: (e) => commit(e.target.value) });
      }
      break;
    case 'modeDuration': {
      const { mode, duration } = splitModeDuration(value ?? '');
      let dur;
      const sel = h('select', {
        class: 'input', disabled,
        onChange: (e) => { dur.hidden = !f.durationModes.includes(e.target.value); io.set(joinModeDuration(e.target.value, dur.value, f.durationModes)); },
      }, h('option', { value: '' }, f.default ? `— default (${f.default}) —` : '—'), f.modes.map((m) => h('option', { value: m, selected: m === mode }, m)));
      dur = h('input', {
        class: 'input w-24', value: duration, placeholder: '10s', disabled, hidden: !f.durationModes.includes(mode),
        onChange: () => io.set(joinModeDuration(sel.value, dur.value, f.durationModes)),
      });
      control = h('div', { class: 'flex gap-2' }, sel, dur);
      break;
    }
    case 'json':
      control = h('textarea', { class: 'input mono', rows: 4, disabled, onChange: (e) => commit(e.target.value) }, formatInput(f, value));
      break;
    case 'secret':
      control = io.secret ? secretControl(f, io.secret, disabled) : h('span', { class: 'text-xs text-slate-500' }, 'secret');
      break;
    default: {
      const type = f.type === 'integer' || f.type === 'number' ? 'number' : 'text';
      control = h('input', {
        class: 'input', type, value: formatInput(f, value), disabled,
        placeholder: f.placeholder ?? (f.default !== undefined ? String(f.default) : f.examples ? String(f.examples[0]) : ''),
        min: f.minimum, max: f.maximum, step: f.type === 'number' ? 'any' : undefined,
        onChange: (e) => commit(e.target.value),
      });
    }
  }
  const node = field(f.title, control, {
    hint: f.description, required: f.required, locked: f.locked, lockReason: f.lockReason,
    cls: f.type === 'json' ? 'col-span-full' : '',
  });
  errorEl = h('span', { class: 'field-error' });
  node.appendChild(errorEl);
  return node;
}

/**
 * Secret control: shows set / not set; never displays the value.
 * @param {{isSet: boolean, pending: string|null|undefined, onChange: (v: string|null|undefined) => void}} s
 *   pending: undefined = no change, string = new value, null = clear
 */
export function secretControl(f, s, disabled) {
  const status = s.pending === null ? badge('will be cleared', 'warn')
    : typeof s.pending === 'string' ? badge('new value staged', 'info')
      : s.isSet ? badge('set', 'ok') : badge('not set', 'muted');
  const set = async () => {
    const v = await secretDialog(f);
    if (typeof v === 'string') s.onChange(v);
  };
  return h('div', { class: 'flex items-center gap-2 flex-wrap min-h-[34px]' },
    icon('key', 'w-4 h-4 text-slate-400'), status,
    disabled ? null : button(s.isSet || typeof s.pending === 'string' ? 'Replace' : 'Set', { size: 'sm', onClick: set }),
    !disabled && (s.isSet || typeof s.pending === 'string') && s.pending !== null ? button('Clear', { size: 'sm', variant: 'ghost', onClick: () => s.onChange(s.isSet ? null : undefined) }) : null,
    s.pending !== undefined ? button('Undo', { size: 'sm', variant: 'ghost', onClick: () => s.onChange(undefined) }) : null);
}

/** Paste or upload a secret value. Resolves with the text or undefined. */
export function secretDialog(f) {
  let ta;
  let info;
  const isPem = /cert|key|ca|pem/i.test(f.path);
  return modal({
    title: `Set ${f.title}`,
    body: h('div', { class: 'space-y-3' },
      h('p', { class: 'text-sm text-slate-600' }, 'The value is written to ', h('code', { class: 'kbd' }, 'local/secrets/'), ' and referenced by secretRef. It is never displayed again. Anyone with app file read access can read it.'),
      ta = isPem
        ? h('textarea', { class: 'input mono', rows: 10, placeholder: '-----BEGIN CERTIFICATE-----\n…', spellcheck: 'false' })
        : h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: 'value' }),
      h('div', { class: 'flex items-center gap-2' },
        button('Load from file…', {
          size: 'sm', iconName: 'upload',
          onClick: async () => {
            const file = await pickFile(isPem ? '.pem,.crt,.cer,.key,.txt' : undefined);
            if (file) { ta.value = file.text; info.textContent = `${file.name} (${file.size} bytes)`; }
          },
        }),
        info = h('span', { class: 'text-xs text-slate-500' }))),
    actions: (close) => [
      button('Cancel', { onClick: () => close(undefined) }),
      button('Stage value', {
        variant: 'primary',
        onClick: () => {
          const v = ta.value;
          if (!v.trim()) { info.textContent = 'Value is empty'; return; }
          if (isPem && /BEGIN/.test(v) === false && !/^[A-Za-z0-9+/=\s]+$/.test(v)) { info.textContent = 'This does not look like PEM'; return; }
          close(isPem ? v.replace(/\r\n/g, '\n').trimEnd() + '\n' : v);
        },
      }),
    ],
  });
}

/**
 * Render grouped fields (basic + collapsible advanced).
 * @param {object[]} fields visible fields
 * @param {(f) => object} ioFor returns {get, set, secret?}
 */
export function renderFieldGroups(fields, ioFor, { advancedOpen = false } = {}) {
  const { basic, advanced } = groupFields(fields);
  const group = ([name, fs]) => h('fieldset', { class: 'fieldset' },
    h('legend', { class: 'legend' }, name),
    h('div', { class: 'form-grid' }, fs.map((f) => renderField(f, ioFor(f)))));
  return h('div', { class: 'space-y-4' },
    basic.map(group),
    advanced.length ? h('details', { class: 'advanced', open: advancedOpen },
      h('summary', null, icon('chevron', 'w-3.5 h-3.5 chev'), `Advanced (${advanced.reduce((n, [, fs]) => n + fs.length, 0)})`),
      h('div', { class: 'space-y-4 pt-3' }, advanced.map(group))) : null);
}
