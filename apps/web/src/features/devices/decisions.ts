import { toast } from 'sonner';
import { approve, reject } from '@/features/devices';
import { retryUnavailable } from '@/features/media/downloads';

/**
 * Approving and rejecting a device, with the feedback every screen gives. `label` is how the toast
 * names it: "Bob’s new device", "your other device".
 */
export async function approveDevice(
  userId: string,
  deviceId: string,
  label: string,
): Promise<boolean> {
  const ok = await approve(userId, deviceId).catch(() => false);
  if (ok) {
    // Photos and videos that were waiting on this device go again now, not at the next retry.
    retryUnavailable();
    toast.success(`Approved ${label}`, {
      description: 'Photos and videos can go to and from it now.',
    });
  } else {
    toast.error('Couldn’t approve that device', {
      description: 'It may have been removed, or its key changed.',
    });
  }
  return ok;
}

export async function rejectDevice(
  userId: string,
  deviceId: string,
  label: string,
): Promise<boolean> {
  const ok = await reject(userId, deviceId).catch(() => false);
  if (ok)
    toast(`Rejected ${label}`, {
      description: 'Photos and videos never go to or from it.',
    });
  else toast.error('Couldn’t reject that device');
  return ok;
}
