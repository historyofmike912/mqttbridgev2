import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { describeNfError, describeDeviceError, pendingWriteMessage, stripRpc } = require('../../lib/nf/describe-error');

describe('describe-error', () => {
  it('strips the gRPC wrapper', () => {
    expect(stripRpc('rpc error: code = Internal desc = Error reading writeback value')).toBe('Error reading writeback value');
    expect(stripRpc('device offline')).toBe('device offline');
  });

  it('explains known command-service errors and keeps NF wording in quotes', () => {
    expect(describeNfError('rpc error: code = Internal desc = Error reading writeback value')).toEqual({
      raw: 'Error reading writeback value',
      text: 'NF could not read the point\'s current value before writing (it keeps it to restore when the command ends) ("Error reading writeback value")',
    });
    expect(describeNfError('Exclusivity violation').text).toMatch(/^another command already holds this priority/);
    expect(describeNfError('something new')).toEqual({ raw: 'something new', text: 'something new' });
    expect(describeNfError(undefined)).toBe(null);
  });

  it('turns BACnet errors into words', () => {
    expect(describeDeviceError('error_class:ERROR_CLASS_OBJECT error_code:ERROR_CODE_UNKNOWN_OBJECT'))
      .toBe('unknown object (the device has no such object) [BACnet ERROR_CODE_UNKNOWN_OBJECT]');
    expect(describeDeviceError('error_class:ERROR_CLASS_COMMUNICATION'))
      .toBe('communication error (no usable answer from the device) [BACnet ERROR_CLASS_COMMUNICATION]');
    expect(describeDeviceError('error_class:ERROR_CLASS_PROPERTY error_code:ERROR_CODE_OTHER'))
      .toBe('property error [BACnet ERROR_CLASS_PROPERTY]');
    expect(describeDeviceError('error_code:ERROR_CODE_SOME_NEW_CODE')).toBe('some new code [BACnet ERROR_CODE_SOME_NEW_CODE]');
    expect(describeDeviceError('Modbus exception 2')).toBe('Modbus exception 2');
  });

  it('builds the pending-write message', () => {
    expect(pendingWriteMessage({ error: 'rpc error: code = Internal desc = Error reading writeback value', attempts: 4, deviceError: 'error_class:ERROR_CLASS_OBJECT error_code:ERROR_CODE_UNKNOWN_OBJECT' }))
      .toBe('write not delivered, NF retrying (attempt 4): NF could not read the point\'s current value before writing (it keeps it to restore when the command ends) ("Error reading writeback value"); device reports: unknown object (the device has no such object) [BACnet ERROR_CODE_UNKNOWN_OBJECT]');
    expect(pendingWriteMessage({ error: 'device offline', attempts: 2, deviceError: 'device offline' })).toBe('write not delivered, NF retrying (attempt 2): device offline');
    expect(pendingWriteMessage({})).toBe('write not delivered, NF retrying');
  });
});
