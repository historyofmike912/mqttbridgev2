import { describe, it, expect } from 'vitest';
import { highlightYaml, highlightJson, escapeHtml, commentIndex, keySplit } from '../../static/js/lib/yaml-highlight.mjs';

const strip = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

describe('ui yaml highlighter', () => {
  const src = `apiVersion: nf.mqtt/v1   # required
metadata:
  id: udmi
  version: 1.0.0
  count: 42
  enabled: true
parameters:
  - name: "group # not a comment"
    pattern: '^[a-z]+$'
topic: "/r/{{ params.registry_id }}/d/{{ group.device }}"
flow: {a: 1, b: [x, "y"]}
script: |
  line one: not a key
  line two
after: <b>&</b>
---`;
  const html = highlightYaml(src);
  it('preserves the text exactly (one line per input line)', () => {
    expect(strip(html)).toBe(src);
    expect(html.split('\n')).toHaveLength(src.split('\n').length);
  });
  it('classifies keys, comments, numbers, booleans, strings', () => {
    expect(html).toContain('<span class="y-key">apiVersion</span>');
    expect(html).toContain('<span class="y-com"># required</span>');
    expect(html).toContain('<span class="y-num">42</span>');
    expect(html).toContain('<span class="y-bool">true</span>');
    expect(html).toContain('<span class="y-punct">- </span>');
  });
  it('does not treat # inside quotes as a comment', () => {
    const line = html.split('\n').find((l) => l.includes('not a comment'));
    expect(line).not.toContain('y-com');
    expect(commentIndex('a: "x # y" # z')).toBe(11);
    expect(commentIndex('a: b#c')).toBe(-1);
    expect(commentIndex("a: 'x#y'")).toBe(-1);
  });
  it('highlights template expressions', () => {
    expect(html).toContain('<span class="y-tpl">{{ params.registry_id }}</span>');
  });
  it('treats block scalar content as strings, not keys', () => {
    const lines = html.split('\n');
    const idx = src.split('\n').findIndex((l) => l.includes('line one'));
    expect(lines[idx]).not.toContain('y-key');
    expect(lines[idx + 2]).toContain('<span class="y-key">after</span>');
  });
  it('escapes HTML', () => {
    expect(html).not.toContain('<b>');
    expect(escapeHtml('<&"\'>')).toBe('&lt;&amp;&quot;&#39;&gt;');
  });
  it('splits keys outside quotes and templates', () => {
    expect(keySplit('a: b')).toBe(1);
    expect(keySplit('"a:b": c')).toBe(5);
    expect(keySplit('{{ a ? b : c }}')).toBe(-1);
    expect(keySplit('url: http://x')).toBe(3);
  });
  it('highlights JSON', () => {
    const j = highlightJson(JSON.stringify({ a: 1, b: 'x<y', c: null, d: true }, null, 2));
    expect(j).toContain('<span class="y-key">&quot;a&quot;</span>:');
    expect(j).toContain('<span class="y-num">1</span>');
    expect(j).toContain('<span class="y-str">&quot;x&lt;y&quot;</span>');
    expect(j).toContain('<span class="y-bool">null</span>');
  });
});
