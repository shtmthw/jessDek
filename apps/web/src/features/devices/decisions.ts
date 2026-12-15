import { toast } from 'sonner';
import { approve, reject, verify } from '@/features/devices';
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

/**
 * Its code was compared with its owner's and they matched (HARDENING.md §4): approved, and marked
 * verified. Only the screens where that's what the person just confirmed call this; a plain
 * "Approve" is `approveDevice`.
 */
export async function verifyDevice(
  userId: string,
  deviceId: string,
  label: string,
): Promise<boolean> {
  const ok = await verify(userId, deviceId).catch(() => false);
  if (ok) {
    retryUnavailable();
    toast.success(`Verified ${label}`, {
      description: 'The codes matched. Photos and videos can go to and from it now.',
    });
  } else {
    toast.error('Couldn’t verify that device', {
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
      description: 'Messages, photos and videos never go to or from it.',
    });
  else toast.error('Couldn’t reject that device');
  return ok;
}
