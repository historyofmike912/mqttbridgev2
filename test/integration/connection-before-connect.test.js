/**
 * MqttConnection.beforeConnect: hooks are awaited before every CONNECT, so a Will set inside an
 * async hook (Sparkplug bdSeq) is the one the broker receives, on the first connect and after a
 * reconnect.
 */
import { describe, it, expect, afterEach } from 'vitest';
import conn from '../../lib/connection/index.js';
import { startBroker, waitFor, quietLog } from './connection-helpers.js';

const { resolveConnection, MqttConnection } = conn;
const cleanup = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

describe('MqttConnection.beforeConnect', () => {
  it('awaits async hooks before each CONNECT; the Will set there is used', async () => {
    const wills = [];
    const b = await startBroker({ preConnect: (client, packet, done) => { wills.push(packet.will ? packet.will.payload.toString() : null); done(null, true); } });
    cleanup.push(() => b.close().catch(() => {}));
    const r = await resolveConnection({ id: 'bc', provider: 'generic', host: '127.0.0.1', port: b.port, transport: 'tcp', clientId: 'bc-1' }, { log: quietLog });
    const c = new MqttConnection(r, { log: quietLog });
    cleanup.push(() => c.stop());
    let seq = 0;
    const off = c.beforeConnect(async () => {
      await new Promise((res) => setTimeout(res, 30));
      seq++;
      c.setWill({ topic: 'will/t', payload: `bdSeq=${seq}`, qos: 0 });
    });
    c.beforeConnect(() => { throw new Error('a failing hook does not block the connect'); });
    await c.start();
    await waitFor(() => c.stats().state === 'connected', { what: 'connected' });
    await c.reconnect('test');
    await waitFor(() => wills.length >= 2 && c.stats().state === 'connected', { what: 'reconnected' });
    expect(wills.slice(0, 2)).toEqual(['bdSeq=1', 'bdSeq=2']);
    off();
    await c.reconnect('again');
    await waitFor(() => wills.length >= 3, { what: 'third connect' });
    expect(wills[2]).toBe('bdSeq=2');
  });
});
