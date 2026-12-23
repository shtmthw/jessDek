import { gql, type TypedDocumentNode } from '@apollo/client';

// ---- Types (mirror apps/server/src/schema.ts) ----
export interface User {
  __typename?: 'User';
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  /** The avatar recipe (JSON). Null: the default character. */
  avatar: string | null;
  online: boolean;
  /** Null when hidden from you (a block between you). */
  lastSeenAt: string | null;
}
export interface Viewer {
  __typename?: 'Viewer';
  id: string;
  username: string;
  displayName: string;
  email: string;
  avatarColor: string;
  /** The avatar recipe (JSON). Null: the default character. */
  avatar: string | null;
  /** False until a new account closes the one-time welcome. */
  welcomed: boolean;
}
export type AttachmentKind = 'IMAGE' | 'VIDEO';
export type MediaPart = 'FILE' | 'POSTER';
export type SignalType = 'HAVE' | 'OFFER' | 'ANSWER' | 'ICE' | 'BYE' | 'RELAY';

/**
 * What the server holds about a file (CRYPTO.md §3, message encryption step 5): its kind and sizes in
 * the clear (it limits them; the sender signs them) and everything else sealed. The bytes travel
 * device to device and are never stored on the server. A receiver opens `sealed` with the epoch key
 * (features/messages/seal.ts) to learn the file's name, type, size in pixels, hashes and preview.
 */
export interface Attachment {
  __typename?: 'Attachment';
  id: string;
  kind: AttachmentKind;
  size: number;
  /** A video's poster size in bytes; null for a photo. */
  posterSize: number | null;
  /** Base64: the file's details, padded and sealed (12 nonce bytes, ciphertext, 16-byte tag). */
  sealed: string;
}
export type AttachmentInput = Omit<Attachment, '__typename' | 'id'>;
/**
 * A message as the server holds it: routing data in the clear, the rest sealed and signed. Nothing
 * here is readable until a receiver has checked `signature` against the sending device's key it
 * trusts and opened `sealedBody` with that sender's epoch key (features/messages/seal.ts).
 */
export interface Message {
  __typename?: 'Message';
  id: string;
  conversationId: string;
  /** The sending device: stamped by the server from the sender's session. */
  senderDeviceId: string;
  /** The number of the sender's key for this chat (their epoch) the message is sealed under. */
  epoch: number;
  /** Base64: the sealed body (the text, the sender's clock and message count). */
  sealedBody: string;
  /** Base64, 4627 bytes: the sending device's ML-DSA-87 signature. */
  signature: string;
  createdAt: string;
  sender: User;
  attachments: Attachment[];
  /** The message this one replies to; null when it isn't a reply. */
  replyTo: ReplyTo | null;
  /** The id of that message: signed with this one, so a receiver needs it to check the signature. */
  replyToId: string | null;
  /** One per person, in the order they first reacted. */
  reactions: Reaction[];
}
/** The quoted message on a reply: sealed like any other, and opened the same way. */
export interface ReplyTo {
  __typename?: 'Message';
  id: string;
  senderDeviceId: string;
  epoch: number;
  sealedBody: string;
  signature: string;
  /** What the quoted message itself replied to (its own signed reply link). */
  replyToId: string | null;
  createdAt: string;
  sender: Pick<User, 'id' | 'displayName' | 'avatarColor'> & { __typename?: 'User' };
  attachments: Attachment[];
}
/**
 * A reaction as the server holds it (CRYPTO.md §3, step 8): who and when in the clear, the emoji
 * sealed. Read it through features/messages/open.ts (`openReaction`, `useShownReactions`), as a
 * reaction to the message it is listed under, never by its fields alone.
 */
export interface Reaction {
  __typename?: 'Reaction';
  /** The reaction id: made by the reactor's browser, new for every change. */
  id: string;
  /** The device that sealed and signed it. */
  deviceId: string;
  /** The reactor's key for the chat it is sealed under. */
  epoch: number;
  /** Base64, 284 bytes. */
  sealedEmoji: string;
  /** Base64, 4627 bytes: the reacting device's ML-DSA-87 signature. */
  signature: string;
  /** When this person last set it (ISO 8601). */
  reactedAt: string;
  user: Pick<User, 'id' | 'displayName'> & { __typename?: 'User' };
}
/**
 * What the chat list mentions: the newest reaction by you or on your message, if newer than the last
 * message. Sealed like any reaction: opened as a reaction to `message`, in the chat it's listed in.
 */
export interface ReactionPreview {
  __typename?: 'ReactionPreview';
  id: string;
  deviceId: string;
  epoch: number;
  sealedEmoji: string;
  signature: string;
  reactedAt: string;
  user: Pick<User, 'id' | 'displayName'> & { __typename?: 'User' };
  /** The message it was on, sealed like any other: the chat list opens it to say what was reacted to. */
  message: {
    __typename?: 'Message';
    id: string;
    conversationId: string;
    senderDeviceId: string;
    epoch: number;
    sealedBody: string;
    signature: string;
    replyToId: string | null;
    sender: { __typename?: 'User'; id: string };
    attachments: Attachment[];
  };
}
export interface IceServer {
  urls: string[];
  username?: string | null;
  credential?: string | null;
}
export interface MediaConfig {
  enabled: boolean;
  relay: boolean;
  maxAttachments: number;
  maxImageBytes: number;
  maxVideoBytes: number;
  iceServers: IceServer[];
}
export interface Conversation {
  __typename?: 'Conversation';
  id: string;
  type: 'DIRECT' | 'GROUP';
  title: string;
  name: string | null;
  unreadCount: number;
  lastMessageAt: string;
  createdAt: string;
  peer: User | null;
  members: User[];
  lastMessage: Message | null;
  /** No sounds, not counted in the tab title. */
  muted: boolean;
  /** You removed this direct chat from your list. */
  hidden: boolean;
  /** Direct chats: you blocked the other person. */
  blockedByMe: boolean;
  /** False in a direct chat where either of you blocked the other. */
  canMessage: boolean;
  /** Groups: the member who can remove people. */
  ownerId: string | null;
  /** The reaction the chat list mentions, if any. */
  lastReaction: ReactionPreview | null;
  /** Chat theme recipe (JSON), the same for everyone. Null: Classic. */
  theme: string | null;
  /** Who last changed the theme, and when (ISO 8601). */
  themeSetBy: (Pick<User, 'id' | 'displayName'> & { __typename?: 'User' }) | null;
  themeSetAt: string | null;
  /** Groups: colours members picked for themselves (the rest are automatic). */
  memberColors: MemberColor[];
  /** Direct chats: a message request that hasn't been accepted. Null: an ordinary chat. */
  request: MessageRequest | null;
  /** Groups: people invited who haven't joined (pending or declined). */
  invites: MemberInvite[];
}
export interface MessageRequest {
  __typename?: 'MessageRequest';
  state: 'PENDING' | 'DECLINED';
  /** You started it; the other person answers. */
  sentByMe: boolean;
  /** When its one message was sent. Null: not yet. */
  sentAt: string | null;
  respondedAt: string | null;
}
export interface MemberInvite {
  __typename?: 'MemberInvite';
  user: User;
  invitedBy: Pick<User, 'id' | 'displayName'> & { __typename?: 'User' };
  state: 'PENDING' | 'DECLINED';
  createdAt: string;
  respondedAt: string | null;
}
/** An invite to a group you're not in yet. */
export interface GroupInvite {
  __typename?: 'GroupInvite';
  id: string;
  conversationId: string;
  name: string;
  invitedBy: User;
  members: User[];
  createdAt: string;
}
export interface MemberColor {
  __typename?: 'MemberColor';
  userId: string;
  color: string;
}
export interface MessagePage {
  __typename?: 'MessagePage';
  messages: Message[];
  hasMore: boolean;
}

/** Someone's card. `recipe` null: the default card. `shared`: only on your own card. */
export interface Card {
  __typename?: 'Card';
  id: string;
  recipe: string | null;
  shared: boolean | null;
  user: User;
}

export type ChatEvent =
  | { __typename: 'MessageAdded'; conversationId: string; message: Message }
  | { __typename: 'ConversationUpdated'; conversationId: string; conversation: Conversation | null }
  | { __typename: 'TypingStarted'; conversationId: string; user: User }
  | { __typename: 'PresenceChanged'; userId: string; online: boolean; lastSeenAt: string | null }
  /** Someone's name or avatar changed: you (in another tab) or someone you share a chat with. */
  | { __typename: 'UserUpdated'; user: User }
  /** Someone's reaction in this chat was added, changed or removed. */
  | {
      __typename: 'ReactionChanged';
      conversationId: string;
      message: { __typename?: 'Message'; id: string; reactions: Reaction[] };
    }
  /** Your invite to a group changed; null once it's gone. */
  | { __typename: 'InviteChanged'; conversationId: string; invite: GroupInvite | null }
  /** Someone answered your message request or group invite. */
  | {
      __typename: 'RequestAnswered';
      conversationId: string;
      kind: 'DIRECT' | 'GROUP';
      groupName: string | null;
      user: User;
      accepted: boolean;
    }
  | MediaRequestedEvent
  | MediaSignalEvent
  | HistoryRequestedEvent
  | HistoryOfferedEvent
  | DeviceVouchRequestedEvent
  | DeviceVouchOfferedEvent
  /** A device was registered by you or someone who can see your devices (and you theirs). */
  | { __typename: 'DeviceAdded'; device: Device }
  /** A device from before KEM keys published its KEM key (nothing else about a device changes). */
  | { __typename: 'DeviceUpdated'; device: Device }
  | { __typename: 'DeviceRemoved'; userId: string; deviceId: string };

/**
 * A signed-in browser's keys (CNSA_PLAN.md phase C): its ML-DSA-87 signing key, and the
 * MLKEM1024-P384 key it signed with it.
 */
export interface Device {
  __typename?: 'Device';
  id: string;
  userId: string;
  /** Base64, 2592 bytes. */
  publicKey: string;
  /**
   * Base64, 1665 bytes: the device's MLKEM1024-P384 public key, to encrypt to it. Null for a device
   * from before KEM keys that hasn't published one yet.
   */
  kemPublicKey?: string | null;
  /** Base64, 4627 bytes: the device's ML-DSA-87 signature over its KEM key (`checkKemKey`). */
  kemSignature?: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface MediaRequestedEvent {
  __typename: 'MediaRequested';
  requestId: string;
  conversationId: string;
  attachmentId: string;
  part: MediaPart;
  fromUserId: string;
  fromPeerId: string;
  /** The requesting tab's device, stamped by the server: its key must sign the handshake. */
  fromDeviceId: string;
}
export interface MediaSignalEvent {
  __typename: 'MediaSignal';
  requestId: string;
  type: SignalType;
  payload: string;
  fromUserId: string;
  fromPeerId: string;
  fromDeviceId: string;
}

/** One of this account's own devices asks another for an epoch key it wasn't sealed (step 11). */
export interface HistoryRequestedEvent {
  __typename: 'HistoryRequested';
  requestId: string;
  conversationId: string;
  ownerId: string;
  epoch: number;
  fromUserId: string;
  fromPeerId: string;
  /** The asking device: the key is re-wrapped for this device's KEM key. */
  fromDeviceId: string;
}

/** One of this account's own devices asks the others about a removed device it never saw. */
export interface DeviceVouchRequestedEvent {
  __typename: 'DeviceVouchRequested';
  requestId: string;
  deviceId: string;
  fromUserId: string;
  fromPeerId: string;
  /** The asking device: the vouch names it. */
  fromDeviceId: string;
}

/** An answer to a vouch request: the removed device's key and when it was seen removed, signed. */
export interface DeviceVouchOfferedEvent {
  __typename: 'DeviceVouchOffered';
  requestId: string;
  deviceId: string;
  /** Base64, 2592 bytes: the removed device's ML-DSA-87 public key. */
  publicKey: string;
  /** When the answering device learned of the removal, by its clock (ms, as digits). */
  removedAt: string;
  /** Base64, 4627 bytes: the answering device's ML-DSA-87 signature over the vouch statement. */
  signature: string;
  fromUserId: string;
  fromPeerId: string;
  /** The answering device, stamped by the server. */
  fromDeviceId: string;
}

/** An answer to a history request: the epoch key, sealed to the asking device and signed. */
export interface HistoryOfferedEvent {
  __typename: 'HistoryOffered';
  requestId: string;
  conversationId: string;
  ownerId: string;
  epoch: number;
  /** Base64, 1725 bytes: the epoch key sealed to the asking device's KEM key. */
  envelope: string;
  /** Base64, 4627 bytes: the answering device's ML-DSA-87 signature over the history envelope. */
  signature: string;
  fromUserId: string;
  fromPeerId: string;
  fromDeviceId: string;
}

type Doc<D, V = Record<string, never>> = TypedDocumentNode<D, V>;

// ---- Fragments ----
export const USER_FIELDS = gql`
  fragment UserFields on User {
    id
    username
    displayName
    avatarColor
    avatar
    online
    lastSeenAt
  }
`;
export const ATTACHMENT_FIELDS = gql`
  fragment AttachmentFields on Attachment {
    id
    kind
    size
    posterSize
    sealed
  }
`;
export const REACTION_FIELDS = gql`
  fragment ReactionFields on Reaction {
    id
    deviceId
    epoch
    sealedEmoji
    signature
    reactedAt
    user {
      id
      displayName
    }
  }
`;
/** Just a message's reactions, for applying a live ReactionChanged. */
export const MESSAGE_REACTIONS = gql`
  fragment MessageReactions on Message {
    id
    reactions {
      ...ReactionFields
    }
  }
  ${REACTION_FIELDS}
`;
export const MESSAGE_FIELDS = gql`
  fragment MessageFields on Message {
    id
    conversationId
    senderDeviceId
    epoch
    sealedBody
    signature
    replyToId
    createdAt
    sender {
      ...UserFields
    }
    attachments {
      ...AttachmentFields
    }
    replyTo {
      id
      senderDeviceId
      epoch
      sealedBody
      signature
      replyToId
      createdAt
      sender {
        id
        displayName
        avatarColor
      }
      attachments {
        ...AttachmentFields
      }
    }
    reactions {
      ...ReactionFields
    }
  }
  ${USER_FIELDS}
  ${ATTACHMENT_FIELDS}
  ${REACTION_FIELDS}
`;
export const CONVERSATION_FIELDS = gql`
  fragment ConversationFields on Conversation {
    id
    type
    title
    name
    unreadCount
    lastMessageAt
    createdAt
    muted
    hidden
    blockedByMe
    canMessage
    ownerId
    peer {
      ...UserFields
    }
    members {
      ...UserFields
    }
    lastMessage {
      ...MessageFields
    }
    theme
    themeSetAt
    themeSetBy {
      id
      displayName
    }
    memberColors {
      userId
      color
    }
    request {
      state
      sentByMe
      sentAt
      respondedAt
    }
    invites {
      state
      createdAt
      respondedAt
      user {
        ...UserFields
      }
      invitedBy {
        id
        displayName
      }
    }
    lastReaction {
      id
      deviceId
      epoch
      sealedEmoji
      signature
      reactedAt
      user {
        id
        displayName
      }
      message {
        id
        conversationId
        senderDeviceId
        epoch
        sealedBody
        signature
        replyToId
        sender {
          id
        }
        attachments {
          ...AttachmentFields
        }
      }
    }
  }
  ${USER_FIELDS}
  ${MESSAGE_FIELDS}
`;
const VIEWER_FIELDS = gql`
  fragment ViewerFields on Viewer {
    id
    username
    displayName
    email
    avatarColor
    avatar
    welcomed
  }
`;

// ---- Queries ----
export const ME: Doc<{ me: Viewer | null }> = gql`
  query Me {
    me {
      ...ViewerFields
    }
  }
  ${VIEWER_FIELDS}
`;

export const CONVERSATIONS: Doc<{ conversations: Conversation[] }> = gql`
  query Conversations {
    conversations {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const MESSAGES: Doc<
  { messages: MessagePage },
  { conversationId: string; before?: string | null; limit?: number }
> = gql`
  query Messages($conversationId: ID!, $before: ID, $limit: Int) {
    messages(conversationId: $conversationId, before: $before, limit: $limit) {
      hasMore
      messages {
        ...MessageFields
      }
    }
  }
  ${MESSAGE_FIELDS}
`;

/** The message that holds an attachment: a holder asked for a file reads its sealed details from it. */
export const MESSAGE_OF_ATTACHMENT: Doc<
  { messageOfAttachment: Message },
  { attachmentId: string }
> = gql`
  query MessageOfAttachment($attachmentId: ID!) {
    messageOfAttachment(attachmentId: $attachmentId) {
      ...MessageFields
    }
  }
  ${MESSAGE_FIELDS}
`;

export const SEARCH_USERS: Doc<{ searchUsers: User[] }, { query: string }> = gql`
  query SearchUsers($query: String!) {
    searchUsers(query: $query) {
      ...UserFields
    }
  }
  ${USER_FIELDS}
`;

// ---- Mutations ----
export const SIGN_UP: Doc<
  { signUp: Viewer },
  { input: { username: string; email: string; password: string; displayName?: string } }
> = gql`
  mutation SignUp($input: SignUpInput!) {
    signUp(input: $input) {
      ...ViewerFields
    }
  }
  ${VIEWER_FIELDS}
`;

export const SIGN_IN: Doc<{ signIn: Viewer }, { input: { identifier: string; password: string } }> =
  gql`
    mutation SignIn($input: SignInInput!) {
      signIn(input: $input) {
        ...ViewerFields
      }
    }
    ${VIEWER_FIELDS}
  `;

export const SIGN_OUT: Doc<{ signOut: boolean }> = gql`
  mutation SignOut {
    signOut
  }
`;

/** Whether this server runs Roulette, and how many people are in it. Works signed out. */
export const ROULETTE: Doc<{ roulette: { enabled: boolean; online: number } }> = gql`
  query Roulette {
    roulette {
      enabled
      online
    }
  }
`;

/** Only whether it runs here, for the ways in: the number of people changes all the time. */
export const ROULETTE_ENABLED: Doc<{ roulette: { enabled: boolean } }> = gql`
  query RouletteEnabled {
    roulette {
      enabled
    }
  }
`;

/** Lets this browser into Roulette without an account (a cookie for a day). Signs nobody in. */
export const GUEST_PASS: Doc<{ guestPass: boolean }> = gql`
  mutation GuestPass {
    guestPass
  }
`;

export const UPDATE_PROFILE: Doc<
  { updateProfile: Viewer },
  { input: { displayName: string; avatarColor: string } }
> = gql`
  mutation UpdateProfile($input: UpdateProfileInput!) {
    updateProfile(input: $input) {
      ...ViewerFields
    }
  }
  ${VIEWER_FIELDS}
`;

/** Saves the avatar recipe and background colour. `avatar: null` goes back to the default character. */
export const UPDATE_AVATAR: Doc<
  { updateAvatar: Viewer },
  { input: { avatarColor: string; avatar: string | null } }
> = gql`
  mutation UpdateAvatar($input: UpdateAvatarInput!) {
    updateAvatar(input: $input) {
      ...ViewerFields
    }
  }
  ${VIEWER_FIELDS}
`;

export const DISMISS_WELCOME: Doc<{ dismissWelcome: Viewer }> = gql`
  mutation DismissWelcome {
    dismissWelcome {
      ...ViewerFields
    }
  }
  ${VIEWER_FIELDS}
`;

const CARD_FIELDS = gql`
  fragment CardFields on Card {
    id
    recipe
    shared
    user {
      ...UserFields
    }
  }
  ${USER_FIELDS}
`;

export const CARD: Doc<{ card: Card | null }, { username: string }> = gql`
  query Card($username: String!) {
    card(username: $username) {
      ...CardFields
    }
  }
  ${CARD_FIELDS}
`;

// ---- The card deck (CARD_LOADING.md, CARD_DECK_PLAN.md) ----

export type DeckDir = 'LEFT' | 'RIGHT';
export interface DeckStart {
  __typename?: 'DeckStart';
  mode: 'EMPTY' | 'SMALL' | 'LARGE';
  n: number;
  /** SMALL: every match, the middle card first. */
  cards: Card[];
  /** LARGE: the middle card, and a batch each side (nearest first). */
  m: Card | null;
  right: Card[];
  left: Card[];
}

export const DECK_START: Doc<{ deckStart: DeckStart }> = gql`
  query DeckStart {
    deckStart {
      mode
      n
      cards {
        ...CardFields
      }
      m {
        ...CardFields
      }
      right {
        ...CardFields
      }
      left {
        ...CardFields
      }
    }
  }
  ${CARD_FIELDS}
`;

export const DECK_CARDS: Doc<
  { deckCards: { __typename?: 'DeckPage'; cards: Card[]; wrapped: boolean } },
  { dir: DeckDir; cursor: string; limit?: number }
> = gql`
  query DeckCards($dir: DeckDir!, $cursor: ID!, $limit: Int) {
    deckCards(dir: $dir, cursor: $cursor, limit: $limit) {
      wrapped
      cards {
        ...CardFields
      }
    }
  }
  ${CARD_FIELDS}
`;

/** Null: they aren't available to you any more (the spec's 410). */
export const DECK_CARD: Doc<{ deckCard: Card | null }, { id: string }> = gql`
  query DeckCard($id: ID!) {
    deckCard(id: $id) {
      ...CardFields
    }
  }
  ${CARD_FIELDS}
`;

export const UPDATE_CARD: Doc<
  { updateCard: Card },
  { input: { recipe?: string | null; shared?: boolean } }
> = gql`
  mutation UpdateCard($input: UpdateCardInput!) {
    updateCard(input: $input) {
      ...CardFields
    }
  }
  ${CARD_FIELDS}
`;

export const START_DIRECT: Doc<{ startDirect: Conversation }, { username: string }> = gql`
  mutation StartDirect($username: String!) {
    startDirect(username: $username) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const RESPOND_TO_REQUEST: Doc<
  { respondToRequest: Conversation | null },
  { conversationId: string; accept: boolean }
> = gql`
  mutation RespondToRequest($conversationId: ID!, $accept: Boolean!) {
    respondToRequest(conversationId: $conversationId, accept: $accept) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const GROUP_INVITE_FIELDS = gql`
  fragment GroupInviteFields on GroupInvite {
    id
    conversationId
    name
    createdAt
    invitedBy {
      ...UserFields
    }
    members {
      ...UserFields
    }
  }
  ${USER_FIELDS}
`;

export const INVITES: Doc<{ invites: GroupInvite[] }> = gql`
  query Invites {
    invites {
      ...GroupInviteFields
    }
  }
  ${GROUP_INVITE_FIELDS}
`;

export const RESPOND_TO_INVITE: Doc<
  { respondToInvite: Conversation | null },
  { conversationId: string; accept: boolean }
> = gql`
  mutation RespondToInvite($conversationId: ID!, $accept: Boolean!) {
    respondToInvite(conversationId: $conversationId, accept: $accept) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const CANCEL_INVITE: Doc<
  { cancelInvite: Conversation },
  { conversationId: string; userId: string }
> = gql`
  mutation CancelInvite($conversationId: ID!, $userId: ID!) {
    cancelInvite(conversationId: $conversationId, userId: $userId) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const CREATE_GROUP: Doc<
  { createGroup: Conversation },
  { name: string; usernames: string[] }
> = gql`
  mutation CreateGroup($name: String!, $usernames: [String!]!) {
    createGroup(name: $name, usernames: $usernames) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const ADD_MEMBERS: Doc<
  { addMembers: Conversation },
  { conversationId: string; usernames: string[] }
> = gql`
  mutation AddMembers($conversationId: ID!, $usernames: [String!]!) {
    addMembers(conversationId: $conversationId, usernames: $usernames) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const RENAME_GROUP: Doc<
  { renameGroup: Conversation },
  { conversationId: string; name: string }
> = gql`
  mutation RenameGroup($conversationId: ID!, $name: String!) {
    renameGroup(conversationId: $conversationId, name: $name) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const LEAVE_GROUP: Doc<{ leaveGroup: boolean }, { conversationId: string }> = gql`
  mutation LeaveGroup($conversationId: ID!) {
    leaveGroup(conversationId: $conversationId)
  }
`;

export const SEND_MESSAGE: Doc<
  { sendMessage: Message },
  {
    /** From `newMessageId()`; the same one for every attempt to send this message. */
    id: string;
    conversationId: string;
    /** The number of the sender's own ready key for this chat that the message is sealed under. */
    epoch: number;
    /** Base64: nonce, ciphertext, tag (features/messages/seal.ts). */
    sealedBody: string;
    /** Base64, 4627 bytes: this device's ML-DSA-87 signature over the message. */
    signature: string;
    attachments?: AttachmentInput[];
    /** The message this one replies to (same chat). */
    replyToId?: string | null;
  }
> = gql`
  mutation SendMessage(
    $id: ID!
    $conversationId: ID!
    $epoch: Int!
    $sealedBody: String!
    $signature: String!
    $attachments: [AttachmentInput!]
    $replyToId: ID
  ) {
    sendMessage(
      id: $id
      conversationId: $conversationId
      epoch: $epoch
      sealedBody: $sealedBody
      signature: $signature
      attachments: $attachments
      replyToId: $replyToId
    ) {
      ...MessageFields
    }
  }
  ${MESSAGE_FIELDS}
`;

/** A reaction sealed by this browser (features/messages/sendReaction.ts). */
export interface SealedReactionInput {
  id: string;
  epoch: number;
  sealedEmoji: string;
  signature: string;
}

/** Sets your one reaction to a message, sealed (a new one replaces it); `reaction: null` removes it. */
export const REACT: Doc<
  { react: { __typename?: 'Message'; id: string; reactions: Reaction[] } },
  { messageId: string; reaction: SealedReactionInput | null }
> = gql`
  mutation React($messageId: ID!, $reaction: SealedReactionInput) {
    react(messageId: $messageId, reaction: $reaction) {
      id
      reactions {
        ...ReactionFields
      }
    }
  }
  ${REACTION_FIELDS}
`;

// ---- Photos and videos (device to device; these run over the WebSocket) ----
export const MEDIA_CONFIG: Doc<{ mediaConfig: MediaConfig }> = gql`
  query MediaConfig {
    mediaConfig {
      enabled
      relay
      maxAttachments
      maxImageBytes
      maxVideoBytes
      iceServers {
        urls
        username
        credential
      }
    }
  }
`;

export const REQUEST_MEDIA: Doc<
  { requestMedia: { requestId: string; candidates: number } },
  { attachmentId: string; part: MediaPart }
> = gql`
  mutation RequestMedia($attachmentId: ID!, $part: MediaPart!) {
    requestMedia(attachmentId: $attachmentId, part: $part) {
      requestId
      candidates
    }
  }
`;

export const SEND_SIGNAL: Doc<
  { sendSignal: boolean },
  { input: { requestId: string; toPeerId: string; type: SignalType; payload: string } }
> = gql`
  mutation SendSignal($input: SignalInput!) {
    sendSignal(input: $input)
  }
`;

export const OPEN_RELAY: Doc<{ openRelay: string }, { requestId: string; holderPeerId: string }> =
  gql`
    mutation OpenRelay($requestId: ID!, $holderPeerId: ID!) {
      openRelay(requestId: $requestId, holderPeerId: $holderPeerId)
    }
  `;

export const SET_CHAT_THEME: Doc<
  { setChatTheme: Conversation },
  { conversationId: string; theme: string | null }
> = gql`
  mutation SetChatTheme($conversationId: ID!, $theme: String) {
    setChatTheme(conversationId: $conversationId, theme: $theme) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const SET_MEMBER_COLOR: Doc<
  { setMemberColor: Conversation },
  { conversationId: string; color: string | null }
> = gql`
  mutation SetMemberColor($conversationId: ID!, $color: String) {
    setMemberColor(conversationId: $conversationId, color: $color) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const MUTE_CONVERSATION: Doc<
  { muteConversation: Conversation },
  { conversationId: string; muted: boolean }
> = gql`
  mutation MuteConversation($conversationId: ID!, $muted: Boolean!) {
    muteConversation(conversationId: $conversationId, muted: $muted) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const HIDE_CONVERSATION: Doc<{ hideConversation: boolean }, { conversationId: string }> =
  gql`
    mutation HideConversation($conversationId: ID!) {
      hideConversation(conversationId: $conversationId)
    }
  `;

export const REMOVE_MEMBER: Doc<
  { removeMember: Conversation },
  { conversationId: string; userId: string }
> = gql`
  mutation RemoveMember($conversationId: ID!, $userId: ID!) {
    removeMember(conversationId: $conversationId, userId: $userId) {
      ...ConversationFields
    }
  }
  ${CONVERSATION_FIELDS}
`;

export const BLOCK_USER: Doc<{ blockUser: User }, { userId: string }> = gql`
  mutation BlockUser($userId: ID!) {
    blockUser(userId: $userId) {
      ...UserFields
    }
  }
  ${USER_FIELDS}
`;

export const UNBLOCK_USER: Doc<{ unblockUser: boolean }, { userId: string }> = gql`
  mutation UnblockUser($userId: ID!) {
    unblockUser(userId: $userId)
  }
`;

export const BLOCKED_USERS: Doc<{ blockedUsers: User[] }> = gql`
  query BlockedUsers {
    blockedUsers {
      ...UserFields
    }
  }
  ${USER_FIELDS}
`;

export const MARK_READ: Doc<{ markRead: Conversation }, { conversationId: string }> = gql`
  mutation MarkRead($conversationId: ID!) {
    markRead(conversationId: $conversationId) {
      id
      unreadCount
    }
  }
`;

export const SET_TYPING: Doc<{ setTyping: boolean }, { conversationId: string }> = gql`
  mutation SetTyping($conversationId: ID!) {
    setTyping(conversationId: $conversationId)
  }
`;

// ---- Device keys (features/devices) ----
export const DEVICE_FIELDS = gql`
  fragment DeviceFields on Device {
    id
    userId
    publicKey
    kemPublicKey
    kemSignature
    createdAt
    lastSeenAt
  }
`;
export const MY_DEVICES: Doc<{ myDevices: Device[] }> = gql`
  query MyDevices {
    myDevices {
      ...DeviceFields
    }
  }
  ${DEVICE_FIELDS}
`;
export const DEVICES: Doc<{ devices: Device[] }, { userId: string }> = gql`
  query Devices($userId: ID!) {
    devices(userId: $userId) {
      ...DeviceFields
    }
  }
  ${DEVICE_FIELDS}
`;
export const REGISTER_DEVICE: Doc<
  { registerDevice: Device },
  { publicKey: string; kemPublicKey: string; kemSignature: string }
> = gql`
  mutation RegisterDevice($publicKey: String!, $kemPublicKey: String!, $kemSignature: String!) {
    registerDevice(
      publicKey: $publicKey
      kemPublicKey: $kemPublicKey
      kemSignature: $kemSignature
    ) {
      ...DeviceFields
    }
  }
  ${DEVICE_FIELDS}
`;
/** For a device from before KEM keys: publishes the KEM key it made since. */
export const PUBLISH_KEM_KEY: Doc<
  { publishKemKey: Device },
  { id: string; kemPublicKey: string; kemSignature: string }
> = gql`
  mutation PublishKemKey($id: ID!, $kemPublicKey: String!, $kemSignature: String!) {
    publishKemKey(id: $id, kemPublicKey: $kemPublicKey, kemSignature: $kemSignature) {
      ...DeviceFields
    }
  }
  ${DEVICE_FIELDS}
`;
export const REMOVE_DEVICE: Doc<{ removeDevice: boolean }, { id: string }> = gql`
  mutation RemoveDevice($id: ID!) {
    removeDevice(id: $id)
  }
`;

// ---- Epoch keys (CRYPTO.md §3, features/messages/epochs.ts) ----
export interface KeyEpochData {
  id: string;
  conversationId: string;
  userId: string;
  number: number;
  creatorDeviceId: string;
  announcement: string;
  signature: string;
  envelope: string | null;
  ready: boolean;
}
const KEY_EPOCH_FIELDS = gql`
  fragment KeyEpochFields on KeyEpoch {
    id
    conversationId
    userId
    number
    creatorDeviceId
    announcement
    signature
    envelope
    ready
  }
`;
export const KEY_EPOCH: Doc<
  { keyEpoch: KeyEpochData | null },
  { conversationId: string; userId: string; number: number }
> = gql`
  query KeyEpoch($conversationId: ID!, $userId: ID!, $number: Int!) {
    keyEpoch(conversationId: $conversationId, userId: $userId, number: $number) {
      ...KeyEpochFields
    }
  }
  ${KEY_EPOCH_FIELDS}
`;
export interface MyKeyEpochData {
  latest: KeyEpochData | null;
  /** Messages stored under `latest`. */
  sent: number;
  next: number;
  /** Who is in the chat now (the server's word, not a cached list). */
  members: string[];
  /** Per member, the ids of their devices that could be recipients now. */
  devices: { userId: string; deviceIds: string[] }[];
}
export const MY_KEY_EPOCH: Doc<{ myKeyEpoch: MyKeyEpochData }, { conversationId: string }> = gql`
  query MyKeyEpoch($conversationId: ID!) {
    myKeyEpoch(conversationId: $conversationId) {
      next
      sent
      members
      devices {
        userId
        deviceIds
      }
      latest {
        ...KeyEpochFields
      }
    }
  }
  ${KEY_EPOCH_FIELDS}
`;
export const CREATE_KEY_EPOCH: Doc<
  { createKeyEpoch: KeyEpochData },
  {
    conversationId: string;
    number: number;
    announcement: string;
    signature: string;
    recipientDeviceIds: string[];
  }
> = gql`
  mutation CreateKeyEpoch(
    $conversationId: ID!
    $number: Int!
    $announcement: String!
    $signature: String!
    $recipientDeviceIds: [ID!]!
  ) {
    createKeyEpoch(
      conversationId: $conversationId
      number: $number
      announcement: $announcement
      signature: $signature
      recipientDeviceIds: $recipientDeviceIds
    ) {
      ...KeyEpochFields
    }
  }
  ${KEY_EPOCH_FIELDS}
`;
export const ADD_KEY_ENVELOPES: Doc<
  { addKeyEnvelopes: KeyEpochData },
  { epochId: string; envelopes: { deviceId: string; envelope: string }[] }
> = gql`
  mutation AddKeyEnvelopes($epochId: ID!, $envelopes: [KeyEnvelopeInput!]!) {
    addKeyEnvelopes(epochId: $epochId, envelopes: $envelopes) {
      ...KeyEpochFields
    }
  }
  ${KEY_EPOCH_FIELDS}
`;

// ---- History on a new device (step 11) ----
export const REQUEST_HISTORY: Doc<
  { requestHistory: string },
  { conversationId: string; ownerId: string; epoch: number }
> = gql`
  mutation RequestHistory($conversationId: ID!, $ownerId: ID!, $epoch: Int!) {
    requestHistory(conversationId: $conversationId, ownerId: $ownerId, epoch: $epoch)
  }
`;

export const SEND_HISTORY: Doc<
  { sendHistory: boolean },
  { input: { requestId: string; toPeerId: string; envelope: string; signature: string } }
> = gql`
  mutation SendHistory($input: HistoryAnswerInput!) {
    sendHistory(input: $input)
  }
`;

// ---- Removed devices on a new device ----
export const REQUEST_DEVICE_VOUCH: Doc<{ requestDeviceVouch: string }, { deviceId: string }> = gql`
  mutation RequestDeviceVouch($deviceId: ID!) {
    requestDeviceVouch(deviceId: $deviceId)
  }
`;

export const SEND_DEVICE_VOUCH: Doc<
  { sendDeviceVouch: boolean },
  {
    input: {
      requestId: string;
      toPeerId: string;
      publicKey: string;
      removedAt: string;
      signature: string;
    };
  }
> = gql`
  mutation SendDeviceVouch($input: DeviceVouchInput!) {
    sendDeviceVouch(input: $input)
  }
`;

// ---- Subscription ----
export const EVENTS: Doc<{ events: ChatEvent }> = gql`
  subscription Events {
    events {
      __typename
      ... on MessageAdded {
        conversationId
        message {
          ...MessageFields
        }
      }
      ... on ConversationUpdated {
        conversationId
        conversation {
          ...ConversationFields
        }
      }
      ... on TypingStarted {
        conversationId
        user {
          ...UserFields
        }
      }
      ... on PresenceChanged {
        userId
        online
        lastSeenAt
      }
      ... on UserUpdated {
        user {
          ...UserFields
        }
      }
      ... on ReactionChanged {
        conversationId
        message {
          id
          reactions {
            ...ReactionFields
          }
        }
      }
      ... on InviteChanged {
        conversationId
        invite {
          ...GroupInviteFields
        }
      }
      ... on RequestAnswered {
        conversationId
        kind
        groupName
        accepted
        user {
          ...UserFields
        }
      }
      ... on MediaRequested {
        requestId
        conversationId
        attachmentId
        part
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on MediaSignal {
        requestId
        type
        payload
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on HistoryRequested {
        requestId
        conversationId
        ownerId
        epoch
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on HistoryOffered {
        requestId
        conversationId
        ownerId
        epoch
        envelope
        signature
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on DeviceVouchRequested {
        requestId
        deviceId
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on DeviceVouchOffered {
        requestId
        deviceId
        publicKey
        removedAt
        signature
        fromUserId
        fromPeerId
        fromDeviceId
      }
      ... on DeviceAdded {
        device {
          ...DeviceFields
        }
      }
      ... on DeviceUpdated {
        device {
          ...DeviceFields
        }
      }
      ... on DeviceRemoved {
        userId
        deviceId
      }
    }
  }
  ${CONVERSATION_FIELDS}
  ${GROUP_INVITE_FIELDS}
  ${DEVICE_FIELDS}
`;
