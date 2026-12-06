import { Fingerprint } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Dialog } from '@/components/Dialog';
import { cn } from '@/lib/cn';
import { formatAgo } from '@/lib/time';
import { type DeviceEntry } from '@/features/devices';
import { approveDevice, rejectDevice } from './decisions';
import { FingerprintCode } from './Fingerprint';
import { useDevices } from './useDevices';
import { VerifiedMark } from './VerifiedMark';

/** What to say about a device's standing, and in what tone. */
export function stateOf(d: Pick<DeviceEntry, 'state' | 'keyChanged'>): {
  text: string;
  tone: 'good' | 'wait' | 'bad';
} {
  if (d.keyChanged) return { text: 'Key changed · blocked', tone: 'bad' };
  if (d.state === 'trusted') return { text: 'Approved', tone: 'good' };
  if (d.state === 'rejected') return { text: 'Rejected', tone: 'bad' };
  return { text: 'Not approved yet', tone: 'wait' };
}

export function StateChip({ device }: { device: Pick<DeviceEntry, 'state' | 'keyChanged'> }) {
  const { text, tone } = stateOf(device);
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4',
        tone === 'good' && 'bg-online/15 text-online',
        tone === 'wait' && 'bg-brand/10 text-brand-text',
        tone === 'bad' && 'bg-danger/10 text-danger',
      )}
    >
      {text}
    </span>
  );
}

/**
 * Every device this browser knows of for one person, each with its code, to compare with them in
 * person or on a call. The place to approve (or reject) one at leisure; the chat's banner is the
 * quick way.
 */
export function DeviceCodesDialog({
  open,
  onOpenChange,
  userId,
  name,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string;
  /** The person's first name. */
  name: string;
}) {
  const { all } = useDevices(userId);
  const [busy, setBusy] = useState<string | null>(null);

  async function decide(d: DeviceEntry, approve: boolean) {
    setBusy(d.deviceId);
    try {
      const label = `${name}’s device`;
      if (approve) await approveDevice(userId, d.deviceId, label);
      else await rejectDevice(userId, d.deviceId, label);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`${name}’s device codes`}
      description={`Compare each code with ${name} in person or on a call. They find theirs under Settings → Your devices.`}
    >
      {all.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          No devices to show yet. They appear once you’ve opened a chat with {name}.
        </p>
      ) : (
        <ul className="-mx-1 divide-y divide-border">
          {all.map((d) => (
            <li key={d.deviceId} className="space-y-2.5 px-1 py-3.5 first:pt-1 last:pb-1">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm font-medium">Added {formatAgo(d.createdAt)}</p>
                <span className="flex shrink-0 items-center gap-2">
                  <VerifiedMark device={d} />
                  <StateChip device={d} />
                </span>
              </div>
              <FingerprintCode
                userId={userId}
                deviceId={d.deviceId}
                label={`${name}’s device code, added ${formatAgo(d.createdAt)}`}
              />
              {d.keyChanged ? (
                <p className="text-xs text-muted-foreground">
                  This device listed a different key than the one you first saw. That can’t happen
                  honestly, so it stays blocked.
                </p>
              ) : d.state === 'trusted' ? null : (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    loading={busy === d.deviceId}
                    disabled={busy !== null}
                    onClick={() => void decide(d, true)}
                  >
                    {d.state === 'rejected' ? 'Approve after all' : 'Approve'}
                  </Button>
                  {d.state === 'rejected' ? null : (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy !== null}
                      onClick={() => void decide(d, false)}
                    >
                      Reject
                    </Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

/**
 * A button that opens someone's device codes, for beside a card's other actions. It's not there at
 * all until this browser knows of a device of theirs (it learns them when a chat with them opens),
 * so a stranger's card stays clean. A dot says a device is waiting for approval.
 */
export function DeviceCodesButton({
  userId,
  name,
  className,
}: {
  userId: string | undefined;
  name: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const { all, pending } = useDevices(userId);
  if (!userId || all.length === 0) return null;
  const first = name.split(' ')[0] ?? name;
  return (
    <>
      <Button variant="secondary" className={cn('flex-1', className)} onClick={() => setOpen(true)}>
        <Fingerprint className="size-4" aria-hidden />
        Device codes
        {pending.length ? (
          <>
            <span aria-hidden className="size-2 rounded-full bg-brand" />
            <span className="sr-only">, {pending.length} waiting for approval</span>
          </>
        ) : null}
      </Button>
      <DeviceCodesDialog open={open} onOpenChange={setOpen} userId={userId} name={first} />
    </>
  );
}
