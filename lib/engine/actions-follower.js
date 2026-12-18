'use strict';
/**
 * Fallback for host-role writes (spike S1 fallback, integration option `writeSource: actions`):
 * follow the command service's raw action stream for the integration's layer and turn
 * WRITE / CLEAR actions into outbound writes. The command service stays the source of truth;
 * no reply reaches the writer, so failures are only logged and counted.
 */
const { errMessage } = require('./util');

class ActionsFollower {
  /** @param {any} integration */
  constructor(integration) {
    this.integ = integration;
    this.handle = null;
    this.counters = { actions: 0, writes: 0, clears: 0, errors: 0, ignored: 0 };
    this.lastError = null;
    this._queue = Promise.resolve();
  }

  start() {
    const integ = this.integ;
    this.handle = integ.nf.commands.observe({ layer: integ.defaultLayer }, (a) => {
      // Serialize so writes reach the broker in command order.
      this._queue = this._queue.then(() => this.onAction(a)).catch((e) => {
        this.counters.errors++;
        this.lastError = errMessage(e);
      });
    });
  }

  /** @param {{type: string, commandId?: string, uuid: string, value?: any, priority?: number, ts?: any}} a */
  async onAction(a) {
    this.counters.actions++;
    // The app layer is shared by every host integration: only act on our own points.
    if (!this.integ.ownsPoint(a.uuid)) {
      this.counters.ignored++;
      return;
    }
    const type = String(a.type || '').toUpperCase();
    // WRITE: a value reached the "device" (us). CLEAR_WRITEBACK_WRITE: the service reverts a
    // cleared/cancelled command by writing back the value it read first; publish that value as a
    // relinquish. CLEAR_WRITEBACK_READ is the read before the first write: nothing to send.
    let value;
    let relinquish = false;
    if ((type === 'WRITE' || type === 'ACTION_WRITE') && !a.error) {
      value = a.value;
      this.counters.writes++;
    } else if (type === 'CLEAR_WRITEBACK_WRITE') {
      value = a.value === undefined ? null : a.value;
      relinquish = true;
      this.counters.clears++;
    } else if (type.includes('CLEAR') && !type.includes('READ')) {
      value = null;
      relinquish = true;
      this.counters.clears++;
    } else {
      this.counters.ignored++;
      return;
    }
    const errors = await this.integ.handleDriverWrites([
      { uuid: a.uuid, value, relinquish, priority: a.priority, command: { id: a.commandId } },
    ], { source: 'actions' });
    if (errors.length) {
      this.counters.errors += errors.length;
      this.lastError = errors[0].message;
      this.integ.log.warn('action write failed', { uuid: a.uuid, error: this.lastError });
    }
  }

  stop() {
    if (this.handle) {
      try { this.handle.stop(); } catch { /* ignore */ }
      this.handle = null;
    }
  }

  status() {
    return { counters: Object.assign({}, this.counters), lastError: this.lastError };
  }
}

module.exports = { ActionsFollower };
