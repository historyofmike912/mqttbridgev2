'use strict';
/**
 * The single backoff policy used by MqttConnection for every reconnect path:
 *  - 'network': exponential growth with ± jitter, capped at maxDelayMs
 *  - 'auth':    same growth, but never shorter than authFailureDelayMs
 *  - 'refresh' / 'manual': immediate (0 ms) and does not count as a failure
 * reset() after a successful CONNACK.
 */
class Backoff {
  /**
   * @param {{initialDelayMs?: number, maxDelayMs?: number, multiplier?: number, jitter?: number, authFailureDelayMs?: number, random?: () => number}} [o]
   */
  constructor(o = {}) {
    this.initialDelayMs = o.initialDelayMs ?? 1000;
    this.maxDelayMs = o.maxDelayMs ?? 120000;
    this.multiplier = o.multiplier ?? 2;
    this.jitter = o.jitter ?? 0.2;
    this.authFailureDelayMs = o.authFailureDelayMs ?? 60000;
    this.random = o.random || Math.random;
    this.attempt = 0;
  }

  /**
   * Delay before the next attempt.
   * @param {'network'|'auth'|'tls'|'refresh'|'manual'} kind
   * @returns {number} ms
   */
  next(kind = 'network') {
    if (kind === 'refresh' || kind === 'manual') return 0;
    const base = Math.min(this.maxDelayMs, this.initialDelayMs * Math.pow(this.multiplier, this.attempt));
    this.attempt += 1;
    const j = this.jitter ? base * this.jitter * (2 * this.random() - 1) : 0;
    let d = Math.max(0, Math.min(this.maxDelayMs, Math.round(base + j)));
    if (kind === 'auth') d = Math.max(d, this.authFailureDelayMs);
    return d;
  }

  reset() {
    this.attempt = 0;
  }
}

module.exports = { Backoff };
