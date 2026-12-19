import {
  gql,
  useApolloClient,
  useSubscription,
  type ApolloClient,
  type Reference,
} from '@apollo/client';
import { useEffect, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  getDevice,
  onDeviceAdded,
  onDeviceRemoved,
  onDeviceUpdated,
  startDevices,
} from '@/features/devices';
import { ownDeviceNotice } from '@/features/devices/notice';
import {
  handleMediaRequested,
  handleMediaSignal,
  hasActiveSends,
  hasUnsentMedia,
  initMedia,
} from '@/features/media';
import { onPresence, onReconnect } from '@/features/media/downloads';
import { forgetConversation } from '@/features/media/store';
import { onDeviceVouchOffered, onDeviceVouchRequested } from '@/features/devices/vouch';
import { onHistoryOffered, onHistoryRequested } from '@/features/messages/epochs';
import {
  appendMessage,
  applyReactions,
  applyUser,
  removeConversation,
  upsertConversation,
} from '@/lib/cacheUpdates';
import { useConnectionState } from '@/lib/connection';
import { CONVERSATIONS, EVENTS, MARK_READ, MESSAGE_FIELDS, type Message } from '@/lib/gql';
import { isOwnConversationExpected, playSound, primeAudio } from '@/lib/sounds';
import { applyInvite, firstName, isIncomingRequest } from '../requests/inbox';
import { useViewer } from '../session/ViewerProvider';
import { getActiveConversation, isOnChat } from './active';
import { clearTyping, markTyping } from './typing';

type AnyClient = ApolloClient<object>;

const CONVERSATION_TYPE = gql`
  fragment ConversationType on Conversation {
    type
  }
`;

const CONVERSATION_MUTED = gql`
  fragment ConversationMuted on Conversation {
    muted
  }
`;

const isMuted = (client: AnyClient, id: string) =>
  client.cache.readFragment<{ muted: boolean }>({
    id: client.cache.identify({ __typename: 'Conversation', id }),
    fragment: CONVERSATION_MUTED,
  })?.muted === true;

const conversationType = (client: AnyClient, id: string) =>
  client.cache.readFragment<{ type: 'DIRECT' | 'GROUP' }>({
    id: client.cache.identify({ __typename: 'Conversation', id }),
    fragment: CONVERSATION_TYPE,
  })?.type;

const isKnownConversation = (client: AnyClient, id: string) =>
  client.cache.readQuery({ query: CONVERSATIONS })?.conversations.some((c) => c.id === id);

/** A message request to you: it waits quietly under Requests (no sound, not in the tab title). */
const isRequestToMe = (client: AnyClient, id: string) => {
  const c = client.cache
    .readQuery({ query: CONVERSATIONS })
    ?.conversations.find((x) => x.id === id);
  return c ? isIncomingRequest(c) : false;
};

const isLookingAt = (conversationId: string) =>
  getActiveConversation() === conversationId &&
  document.visibilityState === 'visible' &&
  document.hasFocus();

/** Puts a new message into the cache: history, sidebar preview, ordering and unread badge. */
export function applyMessage(client: AnyClient, viewerId: string, message: Message) {
  const { conversationId } = message;
  appendMessage(client, message);
  clearTyping(conversationId, message.sender.id);

  const conversationCacheId = client.cache.identify({
    __typename: 'Conversation',
    id: conversationId,
  });
  if (!conversationCacheId) return;
  const fromOther = message.sender.id !== viewerId;
  const watching = fromOther && isLookingAt(conversationId);

  // Make sure the Message entity exists before pointing the conversation at it.
  const messageRef = client.cache.writeFragment({
    id: client.cache.identify({ __typename: 'Message', id: message.id }),
    fragment: MESSAGE_FIELDS,
    fragmentName: 'MessageFields',
    data: message,
  });

  client.cache.modify({
    id: conversationCacheId,
    fields: {
      lastMessage: (existing) => messageRef ?? existing,
      lastMessageAt: () => message.createdAt,
      unreadCount: (count: number, { readField }) => {
        // Already counted: the conversation arrived (e.g. a removed chat coming back) with this
        // message as its latest, and its unread count from the server includes it.
        const last = readField<Reference>('lastMessage');
        if (last && readField<string>('id', last) === message.id) return count;
        return fromOther && !watching ? count + 1 : count;
      },
    },
  });

  if (watching) void client.mutate({ mutation: MARK_READ, variables: { conversationId } });
}

export function EventsProvider({ children }: { children: ReactNode }) {
  const viewer = useViewer();
  // The device key, before the live connection opens: its id goes in the connection's params.
  startDevices(viewer.id);
  const client = useApolloClient() as AnyClient;
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  // Audio can only start after a user gesture; get ready on the first one.
  useEffect(primeAudio, []);

  // Photos and videos: this tab serves and fetches them device to device while signed in.
  useEffect(() => initMedia(client), [client]);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      // Closing now would cut off someone downloading from this tab, or lose media not sent yet.
      if (hasActiveSends() || hasUnsentMedia()) e.preventDefault();
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);

  // Back from a dropped connection: whatever was waiting for a holder gets another go.
  const connection = useConnectionState();
  const lastConnection = useRef(connection);
  useEffect(() => {
    if (lastConnection.current === 'closed' && connection === 'connected') onReconnect();
    lastConnection.current = connection;
  }, [connection]);

  useSubscription(EVENTS, {
    // Events are applied to the cache by hand below; caching the raw union payload only adds noise.
    fetchPolicy: 'no-cache',
    onData: ({ data }) => {
      const event = data.data?.events;
      if (!event) return;

      switch (event.__typename) {
        case 'MessageAdded': {
          const { message } = event;
          // Chime for other people's messages, unless you're looking right at that chat or muted it.
          if (
            message.sender.id !== viewer.id &&
            !isLookingAt(message.conversationId) &&
            !isMuted(client, message.conversationId) &&
            !isRequestToMe(client, message.conversationId)
          )
            playSound(
              conversationType(client, message.conversationId) === 'GROUP' ? 'group' : 'dm',
            );
          applyMessage(client, viewer.id, message);
          break;
        }
        case 'ConversationUpdated':
          if (event.conversation?.hidden) {
            // You removed this chat on another device.
            const viewing = isOnChat(event.conversationId);
            removeConversation(client, event.conversationId);
            if (viewing) navigateRef.current('/', { replace: true });
          } else if (event.conversation) {
            // A conversation you didn't have before: someone started a chat with you or added you
            // to a group (your own new chats and groups stay silent). A chat you'd removed coming
            // back with a new message isn't new: the message makes its own sound.
            const isNew = isKnownConversation(client, event.conversation.id) === false;
            const returning =
              event.conversation.type === 'DIRECT' && event.conversation.lastMessage;
            if (isNew && !returning && !isOwnConversationExpected() && !event.conversation.muted)
              playSound(event.conversation.type === 'GROUP' ? 'addedToGroup' : 'newChat');
            upsertConversation(client, event.conversation);
          } else {
            const viewing = isOnChat(event.conversationId);
            removeConversation(client, event.conversationId);
            void forgetConversation(event.conversationId);
            if (viewing) navigateRef.current('/', { replace: true });
          }
          break;
        case 'InviteChanged':
          // Quiet, like requests: the Requests row picks it up.
          applyInvite(client, event.conversationId, event.invite);
          break;
        case 'RequestAnswered': {
          const name = firstName(event.user.displayName);
          const group = event.groupName ?? 'the group';
          const open = () => navigateRef.current(`/c/${event.conversationId}`);
          if (event.kind === 'DIRECT') {
            if (event.accepted)
              toast.success(`${name} accepted your message request`, {
                description: 'You can chat freely now.',
                action:
                  getActiveConversation() === event.conversationId
                    ? undefined
                    : { label: 'Open', onClick: open },
              });
            else toast(`${name} declined your message request`);
          } else if (event.accepted) {
            toast.success(`${name} joined ${group}`);
          } else {
            toast(`${name} declined the invite to ${group}`);
          }
          break;
        }
        case 'TypingStarted':
          markTyping(
            event.conversationId,
            event.user.id,
            event.user.displayName,
            event.user.avatarColor,
            event.user.avatar,
          );
          break;
        case 'UserUpdated':
          applyUser(client, event.user);
          // Your own Viewer entry (the sidebar, Settings, the studio) is a separate object.
          if (event.user.id === viewer.id) {
            client.cache.modify({
              id: client.cache.identify({ __typename: 'Viewer', id: viewer.id }),
              fields: {
                displayName: () => event.user.displayName,
                avatarColor: () => event.user.avatarColor,
                avatar: () => event.user.avatar,
              },
            });
          }
          break;
        case 'ReactionChanged':
          // Quiet by design: no sound, no unread. The chat-list line, where it changes, comes as
          // its own ConversationUpdated.
          applyReactions(client, event.message);
          break;
        case 'PresenceChanged':
          client.cache.modify({
            id: client.cache.identify({ __typename: 'User', id: event.userId }),
            fields: { online: () => event.online, lastSeenAt: () => event.lastSeenAt },
          });
          if (event.online) onPresence(event.userId);
          break;
        case 'MediaRequested':
          void handleMediaRequested(event);
          break;
        case 'MediaSignal':
          handleMediaSignal(event);
          break;
        case 'HistoryRequested':
          // A new device of your own account asks your other devices for an epoch key it wasn't
          // sealed (step 11): answer if this device holds it.
          void onHistoryRequested(event);
          break;
        case 'HistoryOffered':
          // One of your own other devices answered your request: verify it and open the message.
          void onHistoryOffered(event);
          break;
        case 'DeviceVouchRequested':
          // A new device of your own asks about a removed one it never saw: the founding device
          // hands its key down.
          void onDeviceVouchRequested(event);
          break;
        case 'DeviceVouchOffered':
          // Your founding device answered: check it, and open what that device signed.
          void onDeviceVouchOffered(event);
          break;
        case 'DeviceAdded': {
          void onDeviceAdded(event.device);
          // Your own account got a device that isn't this browser: say so, in case it isn't you.
          const notice = ownDeviceNotice(event.device, viewer.id, getDevice()?.deviceId);
          if (notice)
            toast(notice.title, {
              description: notice.description,
              action: {
                label: notice.action,
                onClick: () => navigateRef.current('/settings#devices'),
              },
            });
          break;
        }
        case 'DeviceUpdated':
          // A device published its KEM key: no toast, it isn't a new device.
          void onDeviceUpdated(event.device);
          break;
        case 'DeviceRemoved':
          void onDeviceRemoved(event.userId, event.deviceId);
          break;
      }
    },
  });

  return <>{children}</>;
}
