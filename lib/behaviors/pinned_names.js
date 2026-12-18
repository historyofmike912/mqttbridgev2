'use strict';
/**
 * pinned_names — freeze the external name of each point (by uuid) the first
 * time it is rendered, so later NF renames do not change what consumers see
 * (DMCE "names stable across NF renames"; docs/behaviors.md#pinned_names).
 *
 * Store layout (api.store): `pinned:<uuid>` -> {name, device, rendered, at, mapped?}.
 * Names pinned by an operator in the integration file (`pinned: {uuid: name}`,
 * passed as options.pinned) always win and are never rewritten. A name from
 * the integration's mapping (point template `name`) replaces an older pin,
 * so a CSV imported after the first run takes effect; NF renames still don't.
 *
 * The engine calls `pinName(view, renderedName)` while computing
 * externalName (lib/engine/exporter.js), then runs its own collision pass. This
 * behavior handles collisions between a NEW name and names already pinned for
 * other uuids in the same scope:
 *  - withhold: the new point keeps its rendered name but is NOT pinned; the
 *    engine's collision pass withholds it, and it is retried on every
 *    recompute (so it gets pinned once the holder disappears or is reset);
 *  - suffix:   `<name>_2`, `<name>_3`, ... (first free), then pinned;
 *  - error:    like withhold, and the collision is reported as an error.
 */

const optionsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    collisions: { enum: ['withhold', 'suffix', 'error'] },
    scope: { enum: ['device', 'integration'], default: 'device' },
    pinned: { type: 'object', additionalProperties: { type: 'string' } },
    warnOnDrift: { type: 'boolean', default: true },
    enabled: { type: 'boolean', default: true },
  },
};

const PREFIX = 'pinned:';

function create(options = {}, api = {}) {
  const log = api.log || { debug() {}, info() {}, warn() {}, error() {} };
  const clock = api.clock || require('../clock');
  const store = api.store;
  const exportCfg = findExport(api);
  const collisions = options.collisions || exportCfg.collisions || 'withhold';
  const scope = options.scope || 'device';
  const manual = { ...(options.pinned || {}) };
  const enabled = options.enabled !== false;

  /** uuid -> pin record */
  const pins = new Map();
  /** scopeKey -> name -> uuid */
  const byName = new Map();
  const drift = new Map(); // uuid -> {pinned, rendered, at}
  const collisionsSeen = new Map(); // `${scopeKey}|${name}` -> {name, holder, uuids: Set, mode}
  let loaded = false;

  const scopeKey = (device) => (scope === 'integration' ? '' : String(device ?? ''));

  function index(uuid, rec) {
    const sk = scopeKey(rec.device);
    if (!byName.has(sk)) byName.set(sk, new Map());
    byName.get(sk).set(rec.name, uuid);
  }
  function unindex(uuid, rec) {
    const m = byName.get(scopeKey(rec.device));
    if (m && m.get(rec.name) === uuid) m.delete(rec.name);
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    if (store && typeof store.keys === 'function') {
      const keys = await store.keys(PREFIX);
      for (const k of keys || []) {
        const rec = await store.get(k);
        if (rec && rec.name) {
          const uuid = k.slice(PREFIX.length);
          pins.set(uuid, rec);
          index(uuid, rec);
        }
      }
    }
  }

  function holderOf(device, name) {
    const m = byName.get(scopeKey(device));
    return m ? m.get(name) : undefined;
  }

  async function save(uuid, rec) {
    if (store) await store.set(PREFIX + uuid, rec);
  }

  /**
   * Engine hook: the external name to use for a point.
   * @param {object} view PointView (device already computed)
   * @param {string} rendered the name export.name produced
   * @param {{mapped?: boolean}} [opts] mapped: the name comes from the integration's mapping
   *   (a point template's `name`), so it replaces an older pin instead of drifting
   * @returns {Promise<string>}
   */
  async function pinName(view, rendered, opts = {}) {
    await load();
    const uuid = view.uuid;
    if (manual[uuid]) return String(manual[uuid]);
    if (!enabled) return rendered;
    const existing = pins.get(uuid);
    if (existing && opts.mapped && rendered !== existing.name) {
      const holder = holderOf(view.device, rendered);
      if (!holder || holder === uuid) {
        unindex(uuid, existing);
        const rec = { name: rendered, device: view.device ?? null, rendered, at: clock.now(), mapped: true };
        pins.set(uuid, rec);
        index(uuid, rec);
        drift.delete(uuid);
        await save(uuid, rec);
        log.info('pinned name replaced by the mapping', { uuid, was: existing.name, now: rendered });
        return rendered;
      }
      log.warn('mapping name is pinned to another point; keeping the old name', { uuid, name: rendered, holder, pinned: existing.name });
    }
    if (existing) {
      if (existing.device !== (view.device ?? null) && scope === 'device') {
        // the point moved device: re-key the index, keep the name
        unindex(uuid, existing);
        existing.device = view.device ?? null;
        index(uuid, existing);
        await save(uuid, existing);
      }
      if (rendered !== existing.rendered) {
        const prev = drift.get(uuid);
        if (!prev || prev.rendered !== rendered) {
          drift.set(uuid, { uuid, pinned: existing.name, rendered, at: clock.now() });
          if (options.warnOnDrift !== false) log.warn('pinned name drift: NF name changed, keeping pinned external name', { uuid, pinned: existing.name, rendered });
        }
      } else {
        drift.delete(uuid);
      }
      return existing.name;
    }
    let name = rendered;
    const holder = holderOf(view.device, name);
    if (holder && holder !== uuid) {
      const ck = `${scopeKey(view.device)}|${name}`;
      if (!collisionsSeen.has(ck)) collisionsSeen.set(ck, { name, device: view.device ?? null, holder, uuids: new Set(), mode: collisions });
      collisionsSeen.get(ck).uuids.add(uuid);
      if (collisions === 'suffix') {
        let i = 2;
        while (holderOf(view.device, `${rendered}_${i}`)) i++;
        name = `${rendered}_${i}`;
      } else {
        const level = collisions === 'error' ? 'error' : 'warn';
        log[level]('pinned name collision', { uuid, name, holder, mode: collisions });
        return rendered; // not pinned; the engine's collision pass withholds it
      }
    }
    const rec = { name, device: view.device ?? null, rendered, at: clock.now(), mapped: !!opts.mapped || undefined };
    pins.set(uuid, rec);
    index(uuid, rec);
    await save(uuid, rec);
    return name;
  }

  /** Forget pins (one uuid, or all). Use with care on live integrations. */
  async function reset(uuid) {
    await load();
    const list = uuid ? [uuid] : [...pins.keys()];
    for (const u of list) {
      const rec = pins.get(u);
      if (!rec) continue;
      unindex(u, rec);
      pins.delete(u);
      drift.delete(u);
      if (store) await store.del(PREFIX + u);
    }
    collisionsSeen.clear();
  }

  return {
    pinName,
    reset,
    async start() { await load(); },
    get(uuid) { return manual[uuid] ? { name: manual[uuid], manual: true } : pins.get(uuid) || null; },
    status() {
      return {
        pinned: pins.size + Object.keys(manual).length,
        manual: Object.keys(manual).length,
        collisions: [...collisionsSeen.values()].map((c) => ({ name: c.name, device: c.device, holder: c.holder, uuids: [...c.uuids], mode: c.mode })),
        drift: [...drift.values()],
      };
    },
  };
}

function findExport(api) {
  const p = api.protocol || {};
  return p.export || (p.roles && p.roles.edge && p.roles.edge.export)
    || (p.definition && p.definition.roles && p.definition.roles.edge && p.definition.roles.edge.export)
    || (p.source && p.source.roles && p.source.roles.edge && p.source.roles.edge.export) || {};
}

module.exports = { name: 'pinned_names', roles: ['edge'], optionsSchema, create };
