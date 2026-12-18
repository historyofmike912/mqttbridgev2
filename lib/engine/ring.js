'use strict';
/** Fixed-size ring buffer for the recent-message log shown in the UI. */
class Ring {
  /** @param {number} size */
  constructor(size = 200) {
    this.size = size;
    /** @type {any[]} */
    this.items = [];
  }
  /** @param {any} item */
  push(item) {
    this.items.push(item);
    if (this.items.length > this.size) this.items.splice(0, this.items.length - this.size);
  }
  /** @param {number} [limit] */
  toArray(limit) {
    return limit ? this.items.slice(-limit) : this.items.slice();
  }
  clear() {
    this.items = [];
  }
}
module.exports = { Ring };
