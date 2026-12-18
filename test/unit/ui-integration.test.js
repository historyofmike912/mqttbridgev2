import { describe, it, expect } from 'vitest';
import {
  splitModeDuration, joinModeDuration, validateWritePolicy, protocolRoles, protocolParameters, roleHasInbound,
  newIntegration, validateIntegration, pinnedRows, WRITE_POLICY_FIELDS,
} from '../../static/js/lib/integration.mjs';
import { normaliseStatus, stateLevel, valueStateLevel } from '../../static/js/lib/status.mjs';
import { secretRefFor, secretFilePath, idFromPath, protocolFileName, connectionPath } from '../../static/js/lib/paths.mjs';

describe('ui write policy', () => {
  it('covers every format §8 option', () => {
    const paths = WRITE_POLICY_FIELDS.map((f) => f.path).sort();
    expect(paths).toEqual(['allow', 'confirm', 'context', 'contextName', 'dedupe', 'enabled', 'extendOnWrite', 'lifetime', 'onConflict', 'onDisconnect', 'onError', 'onLocalOverride', 'priority', 'reassertAfter', 'relinquish'].sort());
  });
  it('splits and joins mode:duration values', () => {
    expect(splitModeDuration('release_after:5m')).toEqual({ mode: 'release_after', duration: '5m' });
    expect(splitModeDuration('keep')).toEqual({ mode: 'keep', duration: '' });
    expect(joinModeDuration('echo', '', ['echo'])).toBe('echo:10s');
    expect(joinModeDuration('none', '3s', ['echo'])).toBe('none');
    expect(joinModeDuration('', 'x')).toBeUndefined();
  });
  it('validates values', () => {
    expect(validateWritePolicy({ priority: 10, lifetime: '30m', confirm: 'echo:10s', onDisconnect: 'release_after:5m', relinquish: ['onNull'] })).toEqual([]);
    expect(validateWritePolicy({ lifetime: '{{ msg.expiry }}' })).toEqual([]);
    expect(validateWritePolicy({ lifetime: 'none' })).toEqual([]);
    const errs = validateWritePolicy({ priority: 17, lifetime: 'soon', confirm: 'echo:x', onDisconnect: 'drop', relinquish: ['never', 'onNull'], reassertAfter: 'later' });
    expect(errs.map((e) => e.path).sort()).toEqual(['confirm', 'lifetime', 'onDisconnect', 'priority', 'reassertAfter', 'relinquish']);
  });
});

describe('ui integration helpers', () => {
  it('reads protocol roles and parameters from entries or definitions', () => {
    expect(protocolRoles({ roles: ['edge'] })).toEqual(['edge']);
    expect(protocolRoles({ definition: { roles: { host: {}, edge: {} } } })).toEqual(['host', 'edge']);
    expect(protocolRoles(null)).toEqual([]);
    expect(protocolParameters({ definition: { parameters: [{ name: 'a' }] } })).toEqual([{ name: 'a' }]);
    expect(roleHasInbound({ definition: { roles: { edge: { inbound: [{}] } } } }, 'edge')).toBe(true);
    expect(roleHasInbound({ definition: { roles: { edge: { outbound: [] } } } }, 'edge')).toBe(false);
    expect(roleHasInbound({}, 'edge')).toBeNull();
  });
  it('validates an integration against the library and connections', () => {
    const it0 = newIntegration('x');
    expect(validateIntegration(it0).map((e) => e.path)).toEqual(['protocol', 'role', 'connection']);
    const ok = { ...it0, protocol: { id: 'udmi' }, role: 'edge', connection: 'c1' };
    const ctx = { protocols: [{ id: 'udmi', roles: ['edge'] }], connections: [{ id: 'c1' }] };
    expect(validateIntegration(ok, ctx)).toEqual([]);
    expect(validateIntegration({ ...ok, role: 'host' }, ctx)[0].message).toMatch(/no host role/);
    expect(validateIntegration({ ...ok, connection: 'zz' }, ctx)[0].path).toBe('connection');
    expect(validateIntegration({ ...ok, writePolicy: { priority: 0 } }, ctx)[0].path).toBe('writePolicy.priority');
    expect(validateIntegration({ ...ok, id: 'Bad Id' }, ctx)[0].path).toBe('id');
  });
  it('normalises pinned names', () => {
    expect(pinnedRows({ u1: 'a', u2: { name: 'b', since: 5 } })).toEqual([{ key: 'u1', name: 'a' }, { key: 'u2', name: 'b', since: 5 }]);
    expect(pinnedRows([{ uuid: 'u', externalName: 'n' }])).toEqual([{ key: 'u', name: 'n', since: undefined }]);
    expect(pinnedRows(null)).toEqual([]);
  });
});

describe('ui status normalisation', () => {
  it('maps engine status and sorts logs newest first', () => {
    const s = normaliseStatus({
      connections: [{ id: 'c', state: 'connected', since: '2024-10-08T15:06:40Z', stats: { sent: 3, received: 4 } }],
      integrations: { i1: { state: 'running', points: 5, protocol: { id: 'udmi' } } },
      messages: [{ ts: 1, topic: 'a' }, { ts: 2, topic: 'b', direction: 'in' }],
      writes: [{ ts: 1, target: 'p', valueState: 'applied' }],
    });
    expect(s.connections[0]).toMatchObject({ id: 'c', sent: 3, received: 4, since: 1728400000000 });
    expect(s.integrations[0]).toMatchObject({ id: 'i1', protocol: 'udmi', points: 5 });
    expect(s.messages.map((m) => m.topic)).toEqual(['b', 'a']);
    expect(s.messages[0].dir).toBe('in');
    expect(s.audit[0]).toMatchObject({ point: 'p', value_state: 'applied' });
    expect(normaliseStatus(null).connections).toEqual([]);
  });
  it('reads the writeback audit as the engine reports it (result, action, nested errors)', () => {
    const s = normaliseStatus({
      audit: [
        { ts: 2, integration: 'i', action: 'write', result: 'failure', device: 'vma-2', point: 'sp', value: 350, priority: 10, commandId: '18', message: 'write not delivered' },
        { ts: 1, integration: 'i', action: 'context_started', context: 'electracom:vma-2', commandId: '18' },
        { ts: 3, action: 'write', result: 'failure', message: { ts: 'x', message: '', error: { message: 'nested text' } } },
        { ts: 0, action: 'relinquish', result: 'ok', reason: 'onNull' },
        { ts: -1, action: 'refused', device: 'vma-2', point: 'sp', message: 'write not allowed by policy' },
      ],
    });
    expect(s.audit.map((a) => [a.value_state, a.message])).toEqual([
      ['failure', 'nested text'],
      ['failure', 'write not delivered'],
      [undefined, 'command 18 started (electracom:vma-2)'],
      [undefined, 'relinquished (onNull)'],
      ['refused', 'write not allowed by policy'],
    ]);
    expect(s.audit[1]).toMatchObject({ action: 'write', command: '18', device: 'vma-2' });
  });
  it('levels', () => {
    expect(stateLevel('auth_failed')).toBe('error');
    expect(stateLevel('reconnecting')).toBe('warn');
    expect(stateLevel('weird')).toBe('muted');
    expect(valueStateLevel('applied')).toBe('ok');
    expect(valueStateLevel('failure')).toBe('error');
  });
});

describe('ui paths', () => {
  it('builds config and secret paths', () => {
    expect(connectionPath('a')).toBe('local/connections/a.json');
    expect(secretRefFor('emqx-prod', 'password')).toBe('emqx-prod/password');
    expect(secretRefFor('emqx-prod', 'tls.ca')).toBe('emqx-prod/ca.pem');
    expect(secretRefFor('c', 'azureIotHub.sharedAccessKey')).toBe('c/azureIotHub-sharedAccessKey');
    expect(secretFilePath('c/../x')).toBe('local/secrets/c/./x');
    expect(idFromPath('/local/connections/emqx.json', 'local/connections/')).toBe('emqx');
    expect(idFromPath('local/connections/sub/x.json', 'local/connections/')).toBeNull();
    expect(protocolFileName('C:\\tmp\\My Proto.YAML')).toBe('my-proto.yaml');
    expect(protocolFileName('x.txt')).toBe('x.txt.yaml');
  });
});
