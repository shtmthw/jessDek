/**
 * Whether this tab is running an older jessDek than a device it swaps photos and videos with: a
 * handshake met a newer version (features/media/secure.ts). Nothing moves between the two until
 * this tab reloads, so it stays set until then, and the OutdatedBanner asks for the reload.
 *
 * Tiny on purpose, with no imports: it's in the main bundle, and the lazy media layer imports it
 * too.
 */
let outdated = false;
const listeners = new Set<() => void>();

export function markOutdated(): void {
  if (outdated) return;
  outdated = true;
  listeners.forEach((l) => l());
}

export const isOutdated = (): boolean => outdated;

/** Calls `listener` when the tab is marked out of date; returns the unsubscribe. */
export function onOutdated(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Test-only: back to up to date. Listeners aren't told; reset before rendering anything. */
export function resetOutdated(): void {
  outdated = false;
}
