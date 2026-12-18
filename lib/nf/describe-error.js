'use strict';
/**
 * Readable text for NF command-service and device errors, for write status
 * messages (UDMI `status.message`, the writeback audit).
 *
 * NF's own wording is kept in quotes, so the message can still be matched
 * against NF logs and its Commands page.
 */

/** Known command-service errors: what the step was, in words. */
const NF_ERRORS = [
  [/error reading writeback value/i, "NF could not read the point's current value before writing (it keeps it to restore when the command ends)"],
  [/exclusivity violation/i, 'another command already holds this priority'],
  [/writes require an active command/i, 'the command had already ended'],
  [/point not found/i, 'NF does not know this point'],
  [/deadline exceeded|timed? ?out|timeout/i, 'the device did not answer in time'],
];

/** BACnet error codes (from `error_code:ERROR_CODE_…`) in words. */
const BACNET_CODES = {
  UNKNOWN_OBJECT: 'unknown object (the device has no such object)',
  UNKNOWN_PROPERTY: 'unknown property',
  WRITE_ACCESS_DENIED: 'write access denied',
  VALUE_OUT_OF_RANGE: 'value out of range',
  INVALID_DATA_TYPE: 'invalid data type for this object',
  TIMEOUT: 'the device did not answer in time',
  DEVICE_BUSY: 'device busy',
  NO_SPACE_TO_WRITE_PROPERTY: 'no space to write the property',
};
const BACNET_CLASSES = {
  COMMUNICATION: 'communication error (no usable answer from the device)',
  DEVICE: 'device error',
  OBJECT: 'object error',
  PROPERTY: 'property error',
  RESOURCES: 'the device is out of resources',
  SECURITY: 'security error',
  SERVICES: 'service error',
};

/** Strip the gRPC wrapper: "rpc error: code = Internal desc = X" -> "X". */
function stripRpc(text) {
  const m = /^\s*rpc error:\s*code\s*=\s*\w+\s*desc\s*=\s*(.*)$/is.exec(text);
  return (m ? m[1] : text).trim();
}

/**
 * A command-service error in words. Returns `{text, raw}`: `raw` is NF's text
 * without the gRPC wrapper; `text` explains it when the error is known and is
 * `raw` otherwise.
 */
function describeNfError(error) {
  if (error === undefined || error === null || error === '') return null;
  const raw = stripRpc(String(error));
  for (const [re, words] of NF_ERRORS) if (re.test(raw)) return { text: `${words} ("${raw}")`, raw };
  return { text: raw, raw };
}

/**
 * A device error as NF stores it on the point, in words. BACnet errors
 * (`error_class:ERROR_CLASS_X error_code:ERROR_CODE_Y`) become e.g.
 * "unknown object (the device has no such object) [BACnet ERROR_CODE_UNKNOWN_OBJECT]";
 * anything else is returned without the gRPC wrapper.
 */
function describeDeviceError(error) {
  if (error === undefined || error === null || error === '') return null;
  const raw = stripRpc(String(error));
  const code = /ERROR_CODE_([A-Z_]+)/.exec(raw);
  const cls = /ERROR_CLASS_([A-Z_]+)/.exec(raw);
  if (code && code[1] !== 'OTHER') {
    const words = BACNET_CODES[code[1]] || code[1].toLowerCase().replace(/_/g, ' ');
    return `${words} [BACnet ERROR_CODE_${code[1]}]`;
  }
  if (cls) {
    const words = BACNET_CLASSES[cls[1]] || `${cls[1].toLowerCase().replace(/_/g, ' ')} error`;
    return `${words} [BACnet ERROR_CLASS_${cls[1]}]`;
  }
  return raw;
}

/**
 * The status message for a write NF has not delivered and is retrying:
 * "write not delivered, NF retrying (attempt 4): <NF step>; device reports: <device error>".
 * The device part is left out when there is none or it says the same as NF.
 */
function pendingWriteMessage({ error, attempts, deviceError } = {}) {
  const nfPart = describeNfError(error);
  const dev = describeDeviceError(deviceError);
  const head = `write not delivered, NF retrying${attempts ? ` (attempt ${attempts})` : ''}`;
  const parts = [nfPart ? `${head}: ${nfPart.text}` : head];
  if (dev && !(nfPart && (dev === nfPart.raw || nfPart.raw.includes(dev)))) parts.push(`device reports: ${dev}`);
  return parts.join('; ');
}

module.exports = { describeNfError, describeDeviceError, pendingWriteMessage, stripRpc };
