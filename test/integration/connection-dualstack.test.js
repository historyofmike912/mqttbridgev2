// Regression: a hostname resolving to several addresses (e.g. localhost → ::1, 127.0.0.1 on CI
// runners) must not fail testConnection when only a later address has a listener.
import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import dns from 'node:dns';
import { Aedes } from 'aedes';
import connection from '../../lib/connection/index.js';

const { testConnection } = connection;

describe('testConnection with multiple resolved addresses', () => {
  const origLookup = dns.promises.lookup;
  let srv;
  let broker;
  afterEach(async () => {
    dns.promises.lookup = origLookup;
    if (srv) await new Promise((r) => srv.close(r));
    if (broker) await new Promise((r) => broker.close(r));
  });

  it('falls through to the address that answers', async () => {
    broker = await Aedes.createBroker();
    srv = net.createServer(broker.handle);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    dns.promises.lookup = async (h, o) =>
      h === 'dualstack.test' ? [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] : origLookup(h, o);
    const r = await testConnection(
      { id: 't', provider: 'generic', transport: 'tcp', host: 'dualstack.test', port: srv.address().port, protocolVersion: '3.1.1' },
      { timeoutMs: 3000 },
    );
    const tcp = r.stages.find((s) => s.stage === 'tcp');
    expect(tcp.ok).toBe(true);
  });
});
