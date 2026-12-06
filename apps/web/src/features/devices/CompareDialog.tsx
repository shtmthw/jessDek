import { useState } from 'react';
import { Button } from '@/components/Button';
import { Dialog } from '@/components/Dialog';
import { getDevice } from '@/features/devices';
import { formatAgo } from '@/lib/time';
import { rejectDevice, verifyDevice } from './decisions';
import { FingerprintCode } from './Fingerprint';

/**
 * "Compare code": the new device's code and this device's, to check with its owner in person or on
 * a call. If they match, it's approved and marked verified; if they don't, reject.
 */
export function CompareDialog({
  open,
  onOpenChange,
  userId,
  deviceId,
  name,
  addedAt,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string;
  deviceId: string;
  /** The owner's first name. */
  name: string;
  /** When the device was registered (ISO), for "added 2 min ago". */
  addedAt: string;
}) {
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const own = getDevice();
  const label = `${name}’s new device`;

  async function decide(match: boolean) {
    setBusy(match ? 'approve' : 'reject');
    try {
      const done = match
        ? await verifyDevice(userId, deviceId, label)
        : await rejectDevice(userId, deviceId, label);
      if (done) onOpenChange(false);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Compare codes"
      description={`Ask ${name} to open Settings → Your devices on their new device and read you the code there.`}
      footer={
        <>
          <Button
            variant="danger"
            loading={busy === 'reject'}
            disabled={busy !== null}
            onClick={() => void decide(false)}
          >
            They don’t match
          </Button>
          <Button
            loading={busy === 'approve'}
            disabled={busy !== null}
            onClick={() => void decide(true)}
          >
            They match · Approve
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <section aria-label={label}>
          <h3 className="text-sm font-semibold">{label}</h3>
          <p className="mb-2 text-xs text-muted-foreground">Added {formatAgo(addedAt)}</p>
          <FingerprintCode userId={userId} deviceId={deviceId} label={`${name}’s device code`} />
        </section>
        {own ? (
          <section aria-label="Your device">
            <h3 className="text-sm font-semibold">Your device</h3>
            <p className="mb-2 text-xs text-muted-foreground">
              The one you’re on. {name} can check this against your card.
            </p>
            <FingerprintCode userId={own.userId} deviceId={own.deviceId} label="Your device code" />
          </section>
        ) : null}
        <p className="text-xs text-muted-foreground">
          If the codes differ, don’t approve it: that device may not be {name}’s.
        </p>
      </div>
    </Dialog>
  );
}
