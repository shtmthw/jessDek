import { RefreshCw } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { Button } from '@/components/Button';
import { isOutdated, onOutdated } from '@/lib/outdated';

/**
 * A slim strip across the top of the app once this tab turns out to be running an older jessDek: a
 * device it swaps photos and videos with speaks a newer handshake (features/media/secure.ts), or
 * the server refuses a message send or a reaction with `OUTDATED_CLIENT` because its schema changed
 * with the encryption release (lib/outdated.ts). Either way nothing moves until a reload, so it
 * stays until then: nothing to dismiss, just Reload. Same family as the InsecureBanner, and stacked
 * under it when both show (only the first strip pads for the notch). The button sits at the end of
 * the sentence, so it stays two lines on a 360px phone.
 */
export function OutdatedBanner() {
  const outdated = useSyncExternalStore(onOutdated, isOutdated, () => false);
  if (!outdated) return null;
  return (
    <div
      role="status"
      aria-label="Update"
      className="flex shrink-0 items-start gap-2.5 border-t border-background/15 bg-foreground px-4 pb-2 pt-2 text-[13px] leading-snug text-background first:border-t-0 first:pt-[max(0.5rem,env(safe-area-inset-top))]"
    >
      <RefreshCw className="mt-px size-4 shrink-0" aria-hidden />
      <p className="min-w-0">
        <strong className="font-semibold">Please reload.</strong> jessDek was updated, and messages,
        photos and videos won’t move until you do.
        <Button
          size="sm"
          className="ml-1.5 h-7 px-2.5 align-middle text-[13px]"
          onClick={() => location.reload()}
        >
          Reload
        </Button>
      </p>
    </div>
  );
}
