import { useMutation, useQuery } from '@apollo/client';
import { LogOut, MonitorSmartphone } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/Button';
import { Skeleton } from '@/components/Skeleton';
import { refreshDevices } from '@/features/devices';
import { MY_DEVICES, REMOVE_DEVICE, type Device } from '@/lib/gql';
import { exit, spring } from '@/lib/motion';
import { formatAgo } from '@/lib/time';
import { approveDevice } from './decisions';
import { StateChip } from './DeviceCodes';
import { FingerprintCode } from './Fingerprint';
import { StrictSwitch } from './StrictSwitch';
import { useDevices, useNow, useOwnDeviceId } from './useDevices';
import { VerifiedMark } from './VerifiedMark';

const swap = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -6, transition: exit.fast },
  transition: spring.soft,
};

/** A device counts as active right now when its connection was seen this recently. */
const ACTIVE_MS = 2 * 60_000;

/**
 * Settings → Your devices: every browser signed in to your account, when it was added and last
 * seen, this one marked, each with its code. Removing a device signs its browser out for good
 * (HARDENING.md §1); removing this one signs you out here. Under the list, the switch for
 * approving every device of new contacts yourself (HARDENING.md §4).
 */
export function YourDevices(props: {
  userId: string;
  /** Removing this device is signing out. */
  onRemoveThis: () => Promise<void>;
}) {
  return (
    <div className="space-y-4">
      <DeviceList {...props} />
      <StrictSwitch />
    </div>
  );
}

function DeviceList({
  userId,
  onRemoveThis,
}: {
  userId: string;
  /** Removing this device is signing out. */
  onRemoveThis: () => Promise<void>;
}) {
  const { data, loading, error, refetch } = useQuery(MY_DEVICES, {
    fetchPolicy: 'cache-and-network',
  });
  const [removeDevice] = useMutation(REMOVE_DEVICE, { refetchQueries: ['MyDevices'] });
  const thisId = useOwnDeviceId();
  const { all: known } = useDevices(userId);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [codeOpen, setCodeOpen] = useState<ReadonlySet<string>>(new Set());
  const now = useNow();

  // Your own list is looked at when this opens, so a device that just signed in shows up at once.
  useEffect(() => {
    void refreshDevices(userId, { force: true }).catch(() => undefined);
  }, [userId]);

  // A device signed in (or was removed) while this is open: the trust store hears it live, so the
  // list is fetched again when the devices it knows of change.
  const knownIds = known.map((d) => d.deviceId).join(',');
  const lastIds = useRef(knownIds);
  useEffect(() => {
    if (lastIds.current === knownIds) return;
    lastIds.current = knownIds;
    void refetch().catch(() => undefined);
  }, [knownIds, refetch]);

  const devices = useMemo(() => {
    const list = [...(data?.myDevices ?? [])];
    // This device first, then the newest.
    return list.sort(
      (a, b) =>
        Number(b.id === thisId) - Number(a.id === thisId) || b.createdAt.localeCompare(a.createdAt),
    );
  }, [data, thisId]);

  async function remove(device: Device) {
    setRemoving(device.id);
    try {
      if (device.id === thisId) {
        await onRemoveThis(); // signing out removes it, and everything else on this device
        return;
      }
      await removeDevice({ variables: { id: device.id } });
      toast.success('Device removed', {
        description:
          'It has to be approved again before messages, photos and videos go to or from it.',
      });
    } catch {
      toast.error('Couldn’t remove that device. Try again.');
    } finally {
      setRemoving(null);
      setConfirming(null);
    }
  }

  if (!data && loading) {
    return (
      <div className="space-y-2" aria-busy>
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-16 w-full rounded-xl" />
      </div>
    );
  }
  if (!data && error) {
    return (
      <p className="text-sm text-muted-foreground">Couldn’t load your devices. Try again later.</p>
    );
  }

  return (
    <ul
      className="divide-y divide-border rounded-xl border border-border"
      aria-label="Your devices"
    >
      {devices.map((device) => {
        const mine = device.id === thisId;
        const entry = known.find((k) => k.deviceId === device.id);
        const showCode = mine || codeOpen.has(device.id);
        const seen = mine
          ? 'Active now'
          : now.getTime() - new Date(device.lastSeenAt).getTime() < ACTIVE_MS
            ? 'Active now'
            : `Last seen ${formatAgo(device.lastSeenAt, now)}`;
        const waiting = entry && entry.state !== 'trusted' && !entry.keyChanged;
        return (
          <li key={device.id} className="space-y-3 px-3.5 py-3" data-device={device.id}>
            <div className="flex items-start gap-3">
              <span
                aria-hidden
                className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
              >
                <MonitorSmartphone className="size-[18px]" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                  {mine ? 'This device' : 'Another device'}
                  {mine ? (
                    <span className="inline-flex items-center rounded-full bg-brand/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-brand-text">
                      You’re here
                    </span>
                  ) : entry ? (
                    <>
                      <StateChip device={entry} />
                      <VerifiedMark device={entry} />
                    </>
                  ) : null}
                </p>
                <p className="text-xs text-muted-foreground">
                  Added {formatAgo(device.createdAt, now)} · {seen}
                </p>
              </div>
              {confirming === device.id ? null : (
                <Button
                  variant="danger"
                  size="sm"
                  aria-label={mine ? 'Remove this device' : 'Remove this other device'}
                  onClick={() => setConfirming(device.id)}
                >
                  Remove
                </Button>
              )}
            </div>

            {showCode ? (
              <div className="space-y-1.5 pl-12">
                <FingerprintCode
                  userId={userId}
                  deviceId={device.id}
                  label={mine ? 'This device’s code' : 'Code of another device'}
                />
                <p className="text-xs text-muted-foreground">
                  {mine
                    ? 'Contacts compare this with what they see for you.'
                    : 'Check it against what that device shows under Settings → Your devices.'}
                </p>
              </div>
            ) : null}

            {mine ? null : (
              <div className="flex flex-wrap gap-2 pl-12">
                {waiting ? (
                  <Button
                    size="sm"
                    onClick={() => void approveDevice(userId, device.id, 'your other device')}
                  >
                    Approve
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={showCode}
                  onClick={() =>
                    setCodeOpen((open) => {
                      const next = new Set(open);
                      if (!next.delete(device.id)) next.add(device.id);
                      return next;
                    })
                  }
                >
                  {showCode ? 'Hide code' : 'Show code'}
                </Button>
              </div>
            )}

            <AnimatePresence initial={false}>
              {confirming === device.id ? (
                <motion.div key="confirm" className="space-y-2 pl-12" {...swap}>
                  <p className="text-sm text-muted-foreground">
                    {mine
                      ? 'Removing this device signs you out here, and photos and videos on it are removed.'
                      : 'Remove this device? Its browser is signed out, and photos and videos on it are removed when it’s next open.'}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={removing !== null}
                      onClick={() => setConfirming(null)}
                    >
                      Keep
                    </Button>
                    <Button
                      variant="danger"
                      className="flex-1"
                      loading={removing === device.id}
                      onClick={() => void remove(device)}
                    >
                      {mine ? (
                        <>
                          <LogOut className="size-4" /> Remove and sign out
                        </>
                      ) : (
                        'Remove device'
                      )}
                    </Button>
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </li>
        );
      })}
      {devices.length === 0 ? (
        <li className="px-3.5 py-3 text-sm text-muted-foreground">
          This device is still setting up its key.
        </li>
      ) : null}
    </ul>
  );
}
