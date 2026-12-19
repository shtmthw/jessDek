import type { Device, Prisma, User } from '@prisma/client';

/** The key a message or reaction is sealed under: its number is what the API exposes (`epoch`). */
export const epoch = { select: { number: true } } as const;

export const messageInclude = {
  sender: true,
  epoch,
  attachments: { orderBy: { position: 'asc' } },
  // The quoted message, one level deep (its own `replyTo` and `reactions` aren't loaded).
  replyTo: { include: { sender: true, epoch, attachments: { orderBy: { position: 'asc' } } } },
  reactions: { include: { user: true, epoch }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.MessageInclude;

export type MessageWithSender = Prisma.MessageGetPayload<{ include: typeof messageInclude }>;

export type ServerEvent =
  | { __typename: 'MessageAdded'; conversationId: string; message: MessageWithSender }
  | { __typename: 'ConversationUpdated'; conversationId: string }
  /** To an invitee: their invite to this group changed (resolved per subscriber). */
  | { __typename: 'InviteChanged'; conversationId: string }
  /** To whoever sent a message request or group invite: `user` answered it. */
  | {
      __typename: 'RequestAnswered';
      conversationId: string;
      kind: 'DIRECT' | 'GROUP';
      groupName: string | null;
      user: User;
      accepted: boolean;
    }
  | { __typename: 'TypingStarted'; conversationId: string; user: User }
  | { __typename: 'UserUpdated'; user: User }
  | { __typename: 'ReactionChanged'; conversationId: string; message: MessageWithSender }
  /** `lastSeenAt` is null when it's hidden from the receiver (a block). */
  | { __typename: 'PresenceChanged'; userId: string; online: boolean; lastSeenAt: Date | null }
  /** To the device's owner and everyone who can see their devices (services/devices.ts). */
  | { __typename: 'DeviceAdded'; device: Device }
  | { __typename: 'DeviceUpdated'; device: Device }
  | { __typename: 'DeviceRemoved'; userId: string; deviceId: string }
  // Peer-targeted: only the one browser tab named in `toPeerId` receives these.
  | {
      __typename: 'HistoryRequested';
      toPeerId: string;
      requestId: string;
      conversationId: string;
      ownerId: string;
      epoch: number;
      fromUserId: string;
      fromPeerId: string;
      fromDeviceId: string;
    }
  | {
      __typename: 'HistoryOffered';
      toPeerId: string;
      requestId: string;
      conversationId: string;
      ownerId: string;
      epoch: number;
      envelope: string;
      signature: string;
      fromUserId: string;
      fromPeerId: string;
      fromDeviceId: string;
    }
  | {
      __typename: 'DeviceVouchRequested';
      toPeerId: string;
      requestId: string;
      deviceId: string;
      fromUserId: string;
      fromPeerId: string;
      fromDeviceId: string;
    }
  | {
      __typename: 'DeviceVouchOffered';
      toPeerId: string;
      requestId: string;
      deviceId: string;
      publicKey: string;
      removedAt: string;
      signature: string;
      fromUserId: string;
      fromPeerId: string;
      fromDeviceId: string;
    }
  | {
      __typename: 'MediaRequested';
      toPeerId: string;
      requestId: string;
      conversationId: string;
      attachmentId: string;
      part: 'FILE' | 'POSTER';
      fromUserId: string;
      fromPeerId: string;
      /** The sending tab's device key, stamped by the server (checked by the browsers' handshake). */
      fromDeviceId: string;
    }
  | {
      __typename: 'MediaSignal';
      toPeerId: string;
      requestId: string;
      type: 'HAVE' | 'OFFER' | 'ANSWER' | 'ICE' | 'BYE' | 'RELAY';
      payload: string;
      fromUserId: string;
      fromPeerId: string;
      /** The sending tab's device key, stamped by the server (checked by the browsers' handshake). */
      fromDeviceId: string;
    };
