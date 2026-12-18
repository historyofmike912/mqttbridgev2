// Shared builders for protocol-* tests.

/** A minimal valid definition; `over` is shallow-merged at the top level. */
export function minimalDef(over = {}) {
  return {
    apiVersion: 'nf.mqtt/v1',
    kind: 'ProtocolDefinition',
    metadata: { id: 'mini', name: 'Mini', version: '1.0.0' },
    parameters: [{ name: 'prefix', type: 'string', default: 'nf' }],
    codecs: { j: { type: 'json' } },
    roles: {
      edge: {
        export: { device: '{{ p.attrs.device_id }}', name: '{{ p.name }}', group: 'device' },
        outbound: [
          {
            name: 'values',
            trigger: ['interval', 'cov'],
            topic: '{{ params.prefix }}/{{ group.device }}/values',
            payload: { points: [{ $each: '{{ points }}', $as: 'p', name: '{{ p.externalName }}', value: '{{ p.value }}' }] },
          },
        ],
      },
      host: {
        identity: { layer: 'hpl:mini:{{ integration.id }}' },
        inbound: [
          {
            name: 'values',
            topic: '{{ params.prefix }}/{device}/values',
            kind: 'data',
            foreach: { path: '{{ msg.points }}', as: 'pt' },
            point: { key: "{{ t.device & '/' & pt.name }}", name: '{{ pt.name }}', value: '{{ pt.value }}' },
          },
        ],
      },
    },
    ...over,
  };
}

export const clone = (x) => JSON.parse(JSON.stringify(x));
