import { BadgeCheck } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { DeviceEntry } from '@/features/devices';
import { exit, spring } from '@/lib/motion';

/**
 * Whether to say a device is verified: its code was compared and matched (HARDENING.md §4), and
 * it's still trusted. A rejected device has lost it already (the store clears it), and a changed
 * key outranks everything, so neither shows the mark whatever an old record says.
 */
export const isVerified = (d: Pick<DeviceEntry, 'state' | 'keyChanged' | 'verified'>): boolean =>
  d.verified === true && d.state === 'trusted' && !d.keyChanged;

/**
 * A small "Verified" mark beside a device's standing. It pops in when a device becomes verified
 * while the list is open, and is simply there when the list opens on one that already is.
 */
export function VerifiedMark({
  device,
}: {
  device: Pick<DeviceEntry, 'state' | 'keyChanged' | 'verified'>;
}) {
  return (
    <AnimatePresence initial={false}>
      {isVerified(device) ? (
        <motion.span
          key="verified"
          className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium leading-4 text-muted-foreground"
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1, transition: spring.pop }}
          exit={{ opacity: 0, scale: 0.8, transition: exit.fast }}
        >
          <BadgeCheck className="size-3.5 text-online" aria-hidden />
          Verified
        </motion.span>
      ) : null}
    </AnimatePresence>
  );
}
