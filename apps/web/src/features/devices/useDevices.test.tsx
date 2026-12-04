import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entry, fake } from './testkit';
import { useDeviceNotices, useDevices, useNow, useOwnDeviceId } from './useDevices';

vi.mock('@/features/devices', async () => await import('./testkit'));

beforeEach(() => fake.reset());
afterEach(() => vi.useRealTimers());

describe('useDevices', () => {
  it('lists a person’s devices, split into approved, waiting and key-changed', () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b1' }),
      entry({ userId: 'bob', deviceId: 'b2', state: 'pending' }),
      entry({ userId: 'bob', deviceId: 'b3', keyChanged: true }),
      entry({ userId: 'bob', deviceId: 'b4', state: 'pending', keyChanged: true }),
      entry({ userId: 'bob', deviceId: 'b5', removed: true }),
      entry({ userId: 'carol', deviceId: 'c1', state: 'pending' }),
    ]);
    const { result } = renderHook(() => useDevices('bob'));
    expect(result.current.all.map((d) => d.deviceId)).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(result.current.pending.map((d) => d.deviceId)).toEqual(['b2']);
    expect(result.current.changed.map((d) => d.deviceId)).toEqual(['b3', 'b4']);
  });

  it('is empty for nobody, and for someone not looked at yet', () => {
    expect(renderHook(() => useDevices(undefined)).result.current.all).toEqual([]);
    expect(renderHook(() => useDevices('bob')).result.current.all).toEqual([]);
  });

  it('follows changes made while it is on screen', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1', state: 'pending' })]);
    const { result } = renderHook(() => useDevices('bob'));
    expect(result.current.pending).toHaveLength(1);
    act(() => fake.patch('bob', 'b1', { state: 'trusted' }));
    expect(result.current.pending).toHaveLength(0);
    act(() => fake.add(entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })));
    expect(result.current.pending.map((d) => d.deviceId)).toEqual(['b2']);
  });

  it('keeps the same lists while nothing changed', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    const { result, rerender } = renderHook(() => useDevices('bob'));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it('switches to another person', () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b1' }),
      entry({ userId: 'carol', deviceId: 'c1' }),
    ]);
    const { result, rerender } = renderHook(({ id }) => useDevices(id), {
      initialProps: { id: 'bob' },
    });
    expect(result.current.all.map((d) => d.deviceId)).toEqual(['b1']);
    rerender({ id: 'carol' });
    expect(result.current.all.map((d) => d.deviceId)).toEqual(['c1']);
  });
});

describe('useDeviceNotices', () => {
  it('collects waiting devices of everyone given, oldest first, and key changes', () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b2', state: 'pending', createdAt: '2026-12-05T10:05:00Z' }),
      entry({
        userId: 'carol',
        deviceId: 'c2',
        state: 'pending',
        createdAt: '2026-12-05T10:01:00Z',
      }),
      entry({ userId: 'bob', deviceId: 'b3', keyChanged: true }),
      entry({ userId: 'dave', deviceId: 'd2', state: 'pending' }),
    ]);
    const { result } = renderHook(() => useDeviceNotices(['bob', 'carol']));
    expect(result.current.waiting.map((d) => d.deviceId)).toEqual(['c2', 'b2']);
    expect(result.current.changed.map((d) => d.deviceId)).toEqual(['b3']);
  });

  it('is empty for an empty chat', () => {
    const { result } = renderHook(() => useDeviceNotices([]));
    expect(result.current).toEqual({ changed: [], waiting: [] });
  });
});

describe('useOwnDeviceId', () => {
  it('is this browser’s device, and follows it being replaced or lost', () => {
    const { result } = renderHook(() => useOwnDeviceId());
    expect(result.current).toBe('mine');
    fake.setOwn({ userId: 'me', deviceId: 'mine-2' });
    expect(result.current).toBe('mine-2');
    fake.setOwn(null);
    expect(result.current).toBeNull();
  });
});

describe('useNow', () => {
  it('moves on by itself, so "added 2 min ago" keeps counting', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    const { result } = renderHook(() => useNow(30_000));
    expect(result.current.toISOString()).toBe('2026-12-05T10:00:00.000Z');
    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current.toISOString()).toBe('2026-12-05T10:00:30.000Z');
  });

  it('stops when the screen goes', () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useNow(1000));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
