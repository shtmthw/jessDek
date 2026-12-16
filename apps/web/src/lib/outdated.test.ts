import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isOutdated,
  markOutdated,
  noteOutdatedErrors,
  onOutdated,
  resetOutdated,
} from './outdated';

beforeEach(resetOutdated);

describe('outdated', () => {
  it('marks the tab out of date once, telling its listeners', () => {
    const heard = vi.fn();
    const off = onOutdated(heard);
    expect(isOutdated()).toBe(false);
    markOutdated();
    markOutdated();
    expect(isOutdated()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    off();
  });

  it('acts on the server’s OUTDATED_CLIENT code, and on nothing else', () => {
    noteOutdatedErrors([{ extensions: { code: 'BAD_USER_INPUT' } }]);
    expect(isOutdated()).toBe(false);
    noteOutdatedErrors([{ extensions: { code: 'OUTDATED_CLIENT' } }]);
    expect(isOutdated()).toBe(true);
  });

  it('is not fooled by an error with no extensions', () => {
    noteOutdatedErrors([{}]);
    noteOutdatedErrors(undefined);
    expect(isOutdated()).toBe(false);
  });
});
