import type { Device } from '@/lib/gql';

/**
 * The toast for a new device on your own account, from a live DeviceAdded event. Null for events
 * that aren't one: another person's device, or this browser's own key being made.
 */
export function ownDeviceNotice(
  device: Pick<Device, 'id' | 'userId'>,
  viewerId: string,
  thisDeviceId: string | null | undefined,
): { title: string; description: string; action: string } | null {
  if (device.userId !== viewerId) return null;
  if (thisDeviceId && device.id === thisDeviceId) return null;
  return {
    title: 'New device on your account',
    description:
      'If it wasn’t you, remove it in Settings. Messages, photos and videos won’t go to it until you approve it.',
    action: 'Review',
  };
}
