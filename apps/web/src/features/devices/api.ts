import type { TypedDocumentNode } from '@apollo/client';
import { print } from 'graphql';

export class DeviceError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DeviceError';
  }
}

export const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/**
 * GraphQL over plain fetch, with the session cookie. Not through Apollo: the Apollo client's
 * WebSocket asks this module for the device id, so importing it here would be a cycle.
 */
export async function call<D, V>(doc: TypedDocumentNode<D, V>, variables: V): Promise<D> {
  const res = await fetch('/graphql', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: print(doc), variables }),
  });
  const body = (await res.json()) as {
    data?: D;
    errors?: { message: string; extensions?: { code?: string } }[];
  };
  const error = body.errors?.[0];
  if (error || !body.data)
    throw new DeviceError(error?.message ?? 'No response', error?.extensions?.code);
  return body.data;
}
