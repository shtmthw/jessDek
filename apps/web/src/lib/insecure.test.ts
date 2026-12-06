import { afterEach, describe, expect, it, vi } from 'vitest';
import { isInsecureContext } from './insecure';

afterEach(() => vi.unstubAllGlobals());

describe('isInsecureContext', () => {
  it('is true on a page the browser calls insecure (plain HTTP away from this machine)', () => {
    vi.stubGlobal('isSecureContext', false);
    expect(isInsecureContext()).toBe(true);
  });

  it('is false on a secure page (HTTPS, or http://localhost)', () => {
    vi.stubGlobal('isSecureContext', true);
    expect(isInsecureContext()).toBe(false);
  });

  it('is false where the browser can’t say: no warning on a guess', () => {
    vi.stubGlobal('isSecureContext', undefined);
    expect(isInsecureContext()).toBe(false);
  });
});
