import { MonitorSmartphone, MoreHorizontal, ShieldAlert, ShieldOff } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Menu, MenuItem } from '@/components/Menu';
import { Reveal } from '@/components/Reveal';
import { type DeviceEntry } from '@/features/devices';
import { formatAgo } from '@/lib/time';
import { CompareDialog } from './CompareDialog';
import { approveDevice, rejectDevice } from './decisions';
import { dismissDevice, useDeviceNotices, useNow } from './useDevices';

const firstName = (name: string) => name.split(' ')[0] ?? name;

interface Person {
  id: string;
  displayName: string;
}

/**
 * What a chat says about the devices of the people in it (CNSA_PLAN.md §5): a warning for each device
 * whose key changed, and one approval banner at a time for a device that's new. Photos and videos
 * go to and from a device only once it's approved here.
 */
export function DeviceNotices({ people }: { people: readonly Person[] }) {
  const { changed, waiting } = useDeviceNotices(people.map((p) => p.id));
  const nameOf = (userId: string) =>
    firstName(people.find((p) => p.id === userId)?.displayName ?? 'Someone');
  const next = waiting[0];
  return (
    <div className="shrink-0">
      <AnimatePresence initial={false}>
        {changed.map((d) => (
          <Reveal key={`changed:${d.userId}/${d.deviceId}`} className="chat-column pb-1.5 pt-2">
            <KeyChanged name={nameOf(d.userId)} />
          </Reveal>
        ))}
        {next ? (
          <Reveal key={`new:${next.userId}/${next.deviceId}`} className="chat-column pb-1.5 pt-2">
            <NewDevice device={next} name={nameOf(next.userId)} more={waiting.length - 1} />
          </Reveal>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** A device of theirs is listed with a different key than before: refused, and can't be approved. */
function KeyChanged({ name }: { name: string }) {
  return (
    <section
      aria-label="Device warning"
      className="flex items-start gap-3 rounded-[1.25rem] border border-danger/30 bg-background px-3.5 py-3 shadow-sm"
    >
      <span
        aria-hidden
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger"
      >
        <ShieldAlert className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold tracking-tight text-danger">
          A device of {name}’s changed its key
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          That can’t happen on its own, so messages, photos and videos never go to or from it. Check
          with {name}, and don’t trust it.
        </p>
      </div>
    </section>
  );
}

/** A device added since you last looked: approve it, compare its code first, put it off, or reject. */
function NewDevice({ device, name, more }: { device: DeviceEntry; name: string; more: number }) {
  const { userId, deviceId } = device;
  const now = useNow();
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = `${name}’s new device`;

  async function approve() {
    setBusy(true);
    try {
      await approveDevice(userId, deviceId, label);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="New device"
      className="flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-[1.25rem] border border-border bg-background px-3.5 py-3 shadow-sm"
    >
      <span
        aria-hidden
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-brand/10 text-brand-text"
      >
        <MonitorSmartphone className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-sm font-semibold tracking-tight">
          {name} has a new device{' '}
          <span className="whitespace-nowrap font-normal text-muted-foreground">
            · added {formatAgo(device.createdAt, now)}
          </span>
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Messages, photos and videos won’t go to it until you approve.
          {more > 0 ? ` ${more} more waiting after this.` : ''}
        </p>
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={() => setComparing(true)}>
          Compare code
        </Button>
        <Button variant="secondary" size="sm" onClick={() => dismissDevice(device)} disabled={busy}>
          Not now
        </Button>
        <Button size="sm" loading={busy} onClick={() => void approve()}>
          Approve
        </Button>
        <Menu
          trigger={
            <Button variant="ghost" size="icon" className="size-9" aria-label={`More for ${label}`}>
              <MoreHorizontal className="size-[18px]" />
            </Button>
          }
        >
          <MenuItem
            icon={ShieldOff}
            danger
            onSelect={() => void rejectDevice(userId, deviceId, label)}
          >
            Reject this device
          </MenuItem>
        </Menu>
      </div>
      <CompareDialog
        open={comparing}
        onOpenChange={setComparing}
        userId={userId}
        deviceId={deviceId}
        name={name}
        addedAt={device.createdAt}
      />
    </section>
  );
}
