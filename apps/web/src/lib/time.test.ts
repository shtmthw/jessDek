import { describe, expect, it } from 'vitest';
import { daysAgo, formatAgo, formatDayLabel, formatLastSeen, formatListTime } from './time';

const NOW = new Date(2025, 5, 11, 15, 30);
const local = (d: number, h = 12, m = 0, month = 5, year = 2025) =>
  new Date(year, month, d, h, m).toISOString();

describe('time formatting', () => {
  it('counts calendar days, not 24h blocks', () => {
    expect(daysAgo(new Date(2025, 5, 11, 0, 1), NOW)).toBe(0);
    expect(daysAgo(new Date(2025, 5, 10, 23, 59), NOW)).toBe(1);
  });

  it('formats the conversation list time', () => {
    expect(formatListTime(local(11, 9, 5), NOW)).toMatch(/9.*05/);
    expect(formatListTime(local(10), NOW)).toBe('Yesterday');
    expect(formatListTime(local(7), NOW)).not.toMatch(/Yesterday|Today/);
    expect(formatListTime(local(1, 12, 0, 4), NOW)).toMatch(/May/);
  });

  it('formats day separators', () => {
    expect(formatDayLabel(local(11), NOW)).toBe('Today');
    expect(formatDayLabel(local(10), NOW)).toBe('Yesterday');
    expect(formatDayLabel(local(1, 12, 0, 4, 2024), NOW)).toMatch(/2024/);
  });

  it('formats last seen', () => {
    expect(formatLastSeen(new Date(NOW.getTime() - 20_000).toISOString(), NOW)).toBe(
      'Last seen just now',
    );
    expect(formatLastSeen(new Date(NOW.getTime() - 5 * 60_000).toISOString(), NOW)).toBe(
      'Last seen 5 min ago',
    );
    expect(formatLastSeen(local(10), NOW)).toBe('Last seen yesterday');
  });

  it('says how long ago something was added', () => {
    const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(formatAgo(ago(20_000), NOW)).toBe('just now');
    expect(formatAgo(ago(2 * 60_000), NOW)).toBe('2 min ago');
    expect(formatAgo(ago(59 * 60_000), NOW)).toBe('59 min ago');
    expect(formatAgo(ago(3 * 3_600_000), NOW)).toBe('3 hr ago');
    expect(formatAgo(local(10), NOW)).toBe('yesterday');
    expect(formatAgo(local(1, 12, 0, 4), NOW)).toMatch(/May/);
    expect(formatAgo(local(1, 12, 0, 4, 2024), NOW)).toMatch(/2024/);
    // A clock that runs ahead of ours is "just now", not a negative number.
    expect(formatAgo(new Date(NOW.getTime() + 60_000).toISOString(), NOW)).toBe('just now');
    expect(formatAgo('not a date', NOW)).toBe('');
  });
});
