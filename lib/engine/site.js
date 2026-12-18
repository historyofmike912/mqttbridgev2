'use strict';
/**
 * Site identity for templates (`site.id`, `site.name`, e.g. in clientId templates):
 * app options siteId / siteName, else env NF_SITE_ID / NF_SITE_NAME (BALENA_DEVICE_NAME_AT_INIT on
 * balena), else the hostname.
 */
const os = require('os');

/** @param {Record<string, any>} [config] app config options */
function siteInfo(config = {}) {
  const host = (() => {
    try {
      return os.hostname();
    } catch {
      return 'nf';
    }
  })();
  const id = String(config.siteId || process.env.NF_SITE_ID || process.env.BALENA_DEVICE_UUID || host);
  const name = String(config.siteName || process.env.NF_SITE_NAME || process.env.BALENA_DEVICE_NAME_AT_INIT || host);
  return { id, name, hostname: host };
}

module.exports = { siteInfo };
