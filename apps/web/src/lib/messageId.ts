/** `prefix` and 16 random bytes in base64url: 24 characters. */
function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const text = btoa(String.fromCharCode(...bytes));
  return `${prefix}${text.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`;
}

/**
 * A new message's id, made here rather than by the server so it exists before anything is sent: the
 * encryption and the signature will name it (CRYPTO.md §3). 16 random bytes as base64url after `m_`,
 * 24 characters. `getRandomValues` also works on plain-HTTP pages, where `randomUUID` doesn't.
 *
 * Keep a message's id for every attempt to send it: the server then stores it once, however many
 * attempts get through.
 */
export const newMessageId = (): string => randomId('m_');

/**
 * A new reaction's id (CRYPTO.md §3, step 8): `r_` and 16 random bytes in base64url. A new one for
 * every change of reaction, so each sealed reaction has its own key; the key and the signature name
 * it. The prefix keeps it from ever equalling a message's id.
 */
export const newReactionId = (): string => randomId('r_');
