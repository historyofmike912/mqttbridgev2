import { describe, it, expect } from 'vitest';
import { toMs, relTime, parseDuration, formatDuration, expiryStatus, fmtBytes, utf8ToBase64, base64ToUtf8, slugId, isValidId, prettyPayload } from '../../static/js/lib/format.mjs';

describe('ui format', () => {
  it('normalises timestamps', () => {
    expect(toMs(1728400000)).toBe(1728400000000);
    expect(toMs(1728400000000)).toBe(1728400000000);
    expect(toMs('2024-10-08T15:06:40Z')).toBe(1728400000000);
    expect(toMs({ seconds: '1728400000', nanos: 5e6 })).toBe(1728400000005);
    expect(toMs('1728400000000')).toBe(1728400000000);
    expect(toMs('')).toBeNull();
    expect(toMs('garbage')).toBeNull();
  });
  it('formats relative time', () => {
    const now = 1_000_000_000_000;
    expect(relTime(now - 5000, now)).toBe('5s ago');
    expect(relTime(now + 3 * 60e3, now)).toBe('in 3m');
    expect(relTime(now - 2 * 86400e3, now)).toBe('2d ago');
    expect(relTime(null, now)).toBe('—');
  });
  it('parses and formats durations (format §2)', () => {
    expect(parseDuration('500ms')).toBe(500);
    expect(parseDuration('30s')).toBe(30000);
    expect(parseDuration('1h30m')).toBe(5400000);
    expect(parseDuration(60)).toBe(60000);
    expect(parseDuration('60')).toBe(60000);
    expect(parseDuration('5 minutes')).toBeNull();
    expect(parseDuration('')).toBeNull();
    expect(formatDuration(90000)).toBe('1m30s');
    expect(formatDuration(250)).toBe('250ms');
    expect(formatDuration(0)).toBe('0s');
  });
  it('classifies credential expiry', () => {
    const now = 1_000_000_000_000;
    expect(expiryStatus(null, now).level).toBe('none');
    expect(expiryStatus(now - 1, now).level).toBe('expired');
    expect(expiryStatus(now + 3600e3, now).level).toBe('warn');
    expect(expiryStatus(now + 30 * 86400e3, now).level).toBe('ok');
  });
  it('round-trips UTF-8 through base64', () => {
    const s = 'temp °C — ✓ ' + 'x'.repeat(70000);
    expect(base64ToUtf8(utf8ToBase64(s))).toBe(s);
    expect(utf8ToBase64('hi')).toBe('aGk=');
  });
  it('misc', () => {
    expect(fmtBytes(2048)).toBe('2.0 KB');
    expect(slugId('EMQX Prod (EU)!')).toBe('emqx-prod-eu');
    expect(isValidId('emqx-prod')).toBe(true);
    expect(isValidId('-bad')).toBe(false);
    expect(isValidId('Upper')).toBe(false);
    expect(prettyPayload('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyPayload('not json')).toBe('not json');
  });
});
