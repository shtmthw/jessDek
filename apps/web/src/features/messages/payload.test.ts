// @vitest-environment node
import { decodePadded, encodePadded } from './payload';

describe('padded payloads', () => {
  it('give back exactly what went in, a leading U+FEFF included (the sender and receivers agree)', () => {
    const fields = ['﻿hello', '﻿', 'plain'];
    expect(decodePadded(encodePadded(fields), 3)).toEqual(fields);
  });
});
