'use strict';
/**
 * Admin "test connection" without disturbing live sessions:
 * - the test connects with clientId + "-test" so the broker does not kick the engine's session;
 * - providers whose client id is fixed by identity (azure-iot-hub, clearblade, aws-iot) cannot do
 *   that: while the engine has a live session on the profile, the live status is reported (stage
 *   `live`) instead of connecting; otherwise the test runs and warns that it displaces a session;
 * - the echo topic is `testTopic`, else `<prefix>/nf-mqtt-bridge-test` when the first integration
 *   on the profile has a prefix-like parameter, else lib/connection's default.
 */
const FIXED_ID_PROVIDERS = new Set(['azure-iot-hub', 'clearblade', 'aws-iot']);
const PREFIX_PARAMS = ['prefix', 'topic_prefix', 'root', 'topic_root', 'site'];

/**
 * @param {object} o
 * @param {any} o.connection     lib/connection module
 * @param {any} o.profile
 * @param {any} o.secrets
 * @param {any} [o.site]         {id, name}
 * @param {any} [o.integration]  first integration config using the profile
 * @param {{state: string, since?: number, reason?: string}|null} [o.live] live session status on this profile
 * @param {string} [o.testTopic]
 * @param {number} [o.timeoutMs]
 */
async function runTestConnection(o) {
  const provider = o.profile.provider || 'generic';
  const fixed = FIXED_ID_PROVIDERS.has(provider);
  if (fixed && o.live && (o.live.state === 'connected' || o.live.state === 'connecting' || o.live.state === 'reconnecting')) {
    return {
      ok: o.live.state === 'connected',
      provider,
      live: true,
      stages: [{ stage: 'live', ok: o.live.state === 'connected', ms: 0, detail: `the engine holds the session for this ${provider} identity (${o.live.state}${o.live.since ? ` since ${new Date(o.live.since).toISOString()}` : ''}); not connecting a second client with the same id` }],
    };
  }
  const profile = Object.assign({}, o.profile);
  const warnings = [];
  if (fixed) warnings.push(`${provider} fixes the client id: this test briefly displaces any session using it`);
  else profile.clientId = `${profile.clientId || 'nf-mqtt-bridge'}-test`;
  let testTopic = o.testTopic;
  if (!testTopic && o.integration && o.integration.params) {
    const k = PREFIX_PARAMS.find((n) => typeof o.integration.params[n] === 'string' && o.integration.params[n]);
    if (k) testTopic = `${String(o.integration.params[k]).replace(/\/+$/, '')}/nf-mqtt-bridge-test`;
  }
  const vars = { site: o.site || {}, connection: { id: o.profile.id }, integration: o.integration ? { id: o.integration.id, name: o.integration.name || o.integration.id, role: o.integration.role } : { id: o.profile.id } };
  const r = await o.connection.testConnection(profile, { secrets: o.secrets, timeoutMs: o.timeoutMs || 15000, vars, testTopic });
  if (warnings.length) r.warnings = [...(r.warnings || []), ...warnings];
  return r;
}

module.exports = { runTestConnection, FIXED_ID_PROVIDERS };
