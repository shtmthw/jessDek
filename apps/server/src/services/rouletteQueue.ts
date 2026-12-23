/**
 * Who meets whom in Roulette: the waiting line and the rules for pairing it, with no sockets, timers
 * or database in it (roulette.ts has those). In memory like presence, so one server instance.
 *
 * People are named by a key: `u:<user id>` for an account, `g:<guest id>` for a guest pass.
 */

/** Two people who were paired don't meet again for this long. */
export const MEET_AGAIN_MS = 5 * 60 * 1000;

interface Waiting {
  key: string;
  /** People this one must never be paired with: a block or a recent report, either way. */
  apart: Set<string>;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export class RouletteQueue {
  /** Longest wait first. */
  private line: Waiting[] = [];
  /** Pairs kept apart for a while (they just met, or were just separated) → until when. */
  private resting = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  get size(): number {
    return this.line.length;
  }

  has(key: string): boolean {
    return this.line.some((w) => w.key === key);
  }

  /**
   * Starts waiting, at the back, or at the front for someone whose match never answered (they had
   * already waited their turn). A key waits once: joining again changes nothing.
   */
  join(key: string, apart: Iterable<string> = [], front = false): void {
    if (this.has(key)) return;
    const entry = { key, apart: new Set(apart) };
    if (front) this.line.unshift(entry);
    else this.line.push(entry);
  }

  leave(key: string): void {
    this.line = this.line.filter((w) => w.key !== key);
  }

  /**
   * Keeps two people apart from now on: one blocked or reported the other. That reaches whoever is
   * waiting already. Someone whose list of people to avoid is being read from the database at this
   * moment may have read it just before, so the pair also rests for a while; every later wait reads
   * the list again.
   */
  separate(a: string, b: string): void {
    for (const w of this.line) {
      if (w.key === a) w.apart.add(b);
      if (w.key === b) w.apart.add(a);
    }
    this.rest(a, b);
  }

  /**
   * The next pair, taken out of the line: the longest-waiting person who may meet anyone, with the
   * next one they may meet. The first of the two waited longer. Null when nobody can be paired; call
   * again after any change, and now and then, because a rest can run out while both wait.
   */
  next(): [string, string] | null {
    for (let i = 0; i < this.line.length; i++) {
      const a = this.line[i]!;
      const j = this.line.findIndex((b, at) => at > i && this.mayMeet(a, b));
      if (j < 0) continue;
      const b = this.line[j]!;
      this.line = this.line.filter((w) => w !== a && w !== b);
      this.rest(a.key, b.key);
      return [a.key, b.key];
    }
    return null;
  }

  clear(): void {
    this.line = [];
    this.resting.clear();
  }

  private mayMeet(a: Waiting, b: Waiting): boolean {
    if (a.key === b.key || a.apart.has(b.key) || b.apart.has(a.key)) return false;
    return (this.resting.get(pairKey(a.key, b.key)) ?? 0) <= this.now();
  }

  private rest(a: string, b: string): void {
    const now = this.now();
    if (this.resting.size > 1000)
      for (const [pair, until] of this.resting) if (until <= now) this.resting.delete(pair);
    this.resting.set(pairKey(a, b), now + MEET_AGAIN_MS);
  }
}

/** The server's one line. `safety.blockUser` tells it about a new block (`separate`). */
export const rouletteQueue = new RouletteQueue();
