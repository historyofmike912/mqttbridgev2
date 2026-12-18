// Topic display and filtering helpers. Pure.

/**
 * Split a topic into display segments. Leading `/` gives an empty first level (format §5.5).
 * Pattern segments ({name}, {name?}, {name...}, {name:A|B}) and wildcards are classified.
 * @param {string} topic
 * @returns {{text: string, kind: 'literal'|'empty'|'capture'|'optional'|'rest'|'enum'|'wild'|'template'}[]}
 */
export function topicSegments(topic) {
  const s = String(topic ?? '');
  if (s === '') return [];
  // keep {{ … }} intact even if it contains '/'
  const parts = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('{{', i)) { depth++; buf += '{{'; i++; continue; }
    if (depth && s.startsWith('}}', i)) { depth--; buf += '}}'; i++; continue; }
    if (!depth && s[i] === '/') { parts.push(buf); buf = ''; continue; }
    buf += s[i];
  }
  parts.push(buf);
  return parts.map((text) => {
    if (text === '') return { text, kind: 'empty' };
    if (text === '+' || text === '#') return { text, kind: 'wild' };
    if (/^\{\{.*\}\}$/.test(text)) return { text, kind: 'template' };
    const m = text.match(/^\{([A-Za-z_][\w]*)(\?|\.\.\.|:[^}]+)?\}$/);
    if (m) {
      if (m[2] === '?') return { text, kind: 'optional' };
      if (m[2] === '...') return { text, kind: 'rest' };
      if (m[2]) return { text, kind: 'enum' };
      return { text, kind: 'capture' };
    }
    return { text, kind: 'literal' };
  });
}

/**
 * MQTT topic filter match (+ and #). `$`-prefixed topics are not matched by a leading wildcard.
 * @param {string} filter
 * @param {string} topic
 */
export function mqttMatch(filter, topic) {
  const f = String(filter).split('/');
  const t = String(topic).split('/');
  if ((f[0] === '+' || f[0] === '#') && t[0].startsWith('$')) return false;
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return i === f.length - 1;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/**
 * User-facing log filter: if the query contains MQTT wildcards it is an MQTT filter,
 * otherwise a case-insensitive substring match.
 */
export function topicFilterMatches(query, topic) {
  const q = String(query ?? '').trim();
  if (!q) return true;
  if (q.includes('+') || q.includes('#')) return mqttMatch(q, topic);
  return String(topic ?? '').toLowerCase().includes(q.toLowerCase());
}

/** Shorten a long topic for tables, keeping the first and last levels. */
export function abbreviateTopic(topic, maxLen = 64) {
  const s = String(topic ?? '');
  if (s.length <= maxLen) return s;
  const parts = s.split('/');
  if (parts.length <= 3) return s.slice(0, maxLen - 1) + '…';
  let head = parts[0];
  let tail = parts[parts.length - 1];
  let i = 1;
  let j = parts.length - 2;
  while (i <= j) {
    const nextHead = head + '/' + parts[i];
    if ((nextHead + '/…/' + tail).length > maxLen) break;
    head = nextHead;
    i++;
    if (i > j) break;
    const nextTail = parts[j] + '/' + tail;
    if ((head + '/…/' + nextTail).length > maxLen) break;
    tail = nextTail;
    j--;
  }
  return i > j ? s : head + '/…/' + tail;
}
