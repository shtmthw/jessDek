/**
 * A new message's id, made here rather than by the server so it exists before anything is sent: the
 * encryption and the signature will name it (CRYPTO.md §3). 16 random bytes as base64url after `m_`,
 * 24 characters. `getRandomValues` also works on plain-HTTP pages, where `randomUUID` doesn't.
 *
 * Keep a message's id for every attempt to send it: the server then stores it once, however many
 * attempts get through.
 */
export function newMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const text = btoa(String.fromCharCode(...bytes));
  return `m_${text.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`;
}
