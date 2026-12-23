import { beforeEach, describe, expect, it } from 'vitest';
import { MEET_AGAIN_MS, RouletteQueue } from '../src/services/rouletteQueue.js';

let now = 1_000_000;
let queue: RouletteQueue;
beforeEach(() => {
  now = 1_000_000;
  queue = new RouletteQueue(() => now);
});

describe('the Roulette line', () => {
  it('pairs two people as soon as both wait, longest wait first', () => {
    queue.join('u:a');
    expect(queue.next()).toBeNull();
    queue.join('g:b');
    expect(queue.next()).toEqual(['u:a', 'g:b']);
    expect(queue.size).toBe(0);
    expect(queue.next()).toBeNull();
  });

  it('takes people in the order they came, and those put back first', () => {
    for (const k of ['a', 'b', 'c']) queue.join(k);
    queue.join('d', [], true);
    expect(queue.next()).toEqual(['d', 'a']);
    expect(queue.next()).toEqual(['b', 'c']);
  });

  it('passes over someone nobody here may meet, without holding up the rest', () => {
    queue.join('a', ['b', 'c']);
    queue.join('b');
    queue.join('c');
    expect(queue.next()).toEqual(['b', 'c']);
    expect(queue.has('a')).toBe(true);
    queue.join('d');
    expect(queue.next()).toEqual(['a', 'd']);
  });

  it('fails: meeting yourself, even by waiting twice', () => {
    queue.join('a');
    queue.join('a');
    expect(queue.size).toBe(1);
    expect(queue.next()).toBeNull();
  });

  it('fails: pairing two people when either avoids the other', () => {
    queue.join('a', ['b']);
    queue.join('b');
    expect(queue.next()).toBeNull();
    queue.clear();
    queue.join('a');
    queue.join('b', ['a']);
    expect(queue.next()).toBeNull();
  });

  it('fails: pairing two people again within 5 minutes; after that they may meet', () => {
    queue.join('a');
    queue.join('b');
    expect(queue.next()).not.toBeNull();
    queue.join('b');
    queue.join('a');
    now += MEET_AGAIN_MS - 1;
    expect(queue.next()).toBeNull();
    now += 1;
    expect(queue.next()).toEqual(['b', 'a']);
  });

  it('fails: pairing people one of whom blocked the other while both waited', () => {
    queue.join('a');
    queue.separate('a', 'b'); // before b's wait: b's list may have been read just before the block
    queue.join('b');
    now += MEET_AGAIN_MS;
    expect(queue.next()).toBeNull(); // a's own wait knows for good
    queue.leave('a');
    queue.join('c');
    expect(queue.next()).toEqual(['b', 'c']);
  });

  it('fails: pairing them when the block came while one was still being let in', () => {
    queue.separate('a', 'b');
    queue.join('a');
    queue.join('b');
    expect(queue.next()).toBeNull();
  });

  it('forgets people who leave', () => {
    queue.join('a');
    queue.leave('a');
    queue.join('b');
    expect(queue.next()).toBeNull();
    expect(queue.has('a')).toBe(false);
  });
});
