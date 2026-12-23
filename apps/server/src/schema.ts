import { makeExecutableSchema } from '@graphql-tools/schema';
import { resolvers } from './resolvers.js';

export const typeDefs = /* GraphQL */ `
  type Query {
    me: Viewer
    "Whether this server runs Roulette (live chats between two strangers), and how many people are in it now. Works signed out."
    roulette: Roulette!
    conversations: [Conversation!]!
    conversation(id: ID!): Conversation
    "Messages are returned oldest → newest. Pass the id of the oldest loaded message as \`before\` to page back."
    messages(conversationId: ID!, before: ID, limit: Int = 30): MessagePage!
    "The message that holds an attachment, for a member of its chat (a missing attachment and a non-member look the same). A device asked for a file reads its sealed details from it."
    messageOfAttachment(attachmentId: ID!): Message!
    searchUsers(query: String!): [User!]!
    "Limits and connection settings for photos and videos. Requires sign-in."
    mediaConfig: MediaConfig!
    "People you blocked, most recent first."
    blockedUsers: [User!]!
    "Someone's card. Signed out: only cards shared by link. Null when there's none to show you."
    card(username: String!): Card
    "Your pending group invites, newest first."
    invites: [GroupInvite!]!
    "Starts a deck of people who share an interest with you: a random middle card, how many matches there are, and the first cards."
    deckStart: DeckStart!
    "More cards from one end of a large deck. RIGHT: ids after the cursor, ascending. LEFT: ids before it, descending. Wraps around the ends."
    deckCards(dir: DeckDir!, cursor: ID!, limit: Int = 5): DeckPage!
    "One person's card as the deck shows it. Null when they aren't available to you any more (a block, either way)."
    deckCard(id: ID!): Card
    "This account's active devices (their signing keys), oldest first."
    myDevices: [Device!]!
    "Someone's active devices, if you share a chat, a message request or a group invite with them. Empty otherwise."
    devices(userId: ID!): [Device!]!
    "One member's key for a chat, in one generation (CRYPTO.md §3): its signed announcement, and this browser's device's envelope if it has one. Members of the chat only; null when there's no such epoch."
    keyEpoch(conversationId: ID!, userId: ID!, number: Int!): KeyEpoch
    "Your own key for a chat: the latest generation that every recipient has an envelope for, and the number the next one must have."
    myKeyEpoch(conversationId: ID!): MyKeyEpoch!
  }

  type Roulette {
    enabled: Boolean!
    "People waiting or chatting right now: the real number."
    online: Int!
  }

  "One member's key for one chat, in one generation (an epoch). The server stores it and can read none of it: browsers check the announcement's signature against the device keys they trust, and only a recipient device can open its envelope."
  type KeyEpoch {
    id: ID!
    conversationId: ID!
    "The member whose key it is."
    userId: ID!
    number: Int!
    "The device that made it and signed the announcement."
    creatorDeviceId: ID!
    "Base64: the signed announcement (the epoch's place, a commitment to the key, each recipient device and its envelope's hash)."
    announcement: String!
    "Base64, 4627 bytes: the creator device's ML-DSA-87 signature over the announcement."
    signature: String!
    "Base64, 1725 bytes: the key sealed to this browser's device. Null when it has none (it isn't a recipient, or it has no device)."
    envelope: String
    "Every recipient has its envelope."
    ready: Boolean!
    createdAt: String!
  }

  type MemberDevices {
    userId: ID!
    deviceIds: [ID!]!
  }

  type MyKeyEpoch {
    "The latest epoch that every recipient has an envelope for. Messages can be sent under this one only."
    latest: KeyEpoch
    "How many messages are stored under \`latest\` (0 without one). The browser starts a new epoch at 1000."
    sent: Int!
    "The number the next epoch must have."
    next: Int!
    "Who is in the chat now: a new epoch is sealed to their devices."
    members: [ID!]!
    "Per member, the ids of their devices a new epoch could be sealed to now (active, with a KEM key)."
    devices: [MemberDevices!]!
  }

  input KeyEnvelopeInput {
    deviceId: ID!
    "Base64, 1725 bytes."
    envelope: String!
  }

  "A signed-in browser's public keys: its ML-DSA-87 signing key, and the MLKEM1024-P384 key it signed with it. Browsers sign each photo and video handshake with the signing key's private half; no private key ever leaves them."
  type Device {
    id: ID!
    userId: ID!
    "Base64, 2592 bytes."
    publicKey: String!
    "Base64, 1665 bytes: the key to encrypt to this device. Null for a device from before KEM keys that hasn't published one yet. Set once, never changed."
    kemPublicKey: String
    "Base64, 4627 bytes: the device's ML-DSA-87 signature over its KEM key. Browsers check it against the signing key they already hold for the device; the server doesn't."
    kemSignature: String
    createdAt: String!
    lastSeenAt: String!
  }

  enum DeckMode {
    "No matches yet."
    EMPTY
    "Up to 21 matches: all of them come in deckStart.cards, middle card first."
    SMALL
    "More than 21: the middle card and a batch each side, the rest on demand."
    LARGE
  }

  enum DeckDir {
    LEFT
    RIGHT
  }

  type DeckStart {
    mode: DeckMode!
    "How many people matched when the deck started."
    n: Int!
    "SMALL: every match. The middle card first, then by id ascending, wrapping. Empty otherwise."
    cards: [Card!]!
    "LARGE: the middle card."
    m: Card
    "LARGE: the cards right of the middle, nearest first."
    right: [Card!]!
    "LARGE: the cards left of the middle, nearest first."
    left: [Card!]!
  }

  type DeckPage {
    "Nearest first."
    cards: [Card!]!
    "True when the end of the deck was hit and the rest came from the other end."
    wrapped: Boolean!
  }

  enum MediaPart {
    FILE
    POSTER
  }

  enum SignalType {
    HAVE
    OFFER
    ANSWER
    ICE
    RELAY
    BYE
  }

  input SignalInput {
    requestId: ID!
    toPeerId: ID!
    type: SignalType!
    payload: String!
  }

  type MediaRequest {
    requestId: ID!
    candidates: Int!
  }

  type Mutation {
    signUp(input: SignUpInput!): Viewer!
    signIn(input: SignInInput!): Viewer!
    signOut: Boolean!
    "Lets this browser into Roulette without an account, for a day: sets the guest cookie, or keeps the one it has while that's good. The cookie signs nobody in; only the Roulette socket takes it."
    guestPass: Boolean!
    updateProfile(input: UpdateProfileInput!): Viewer!
    "Saves the avatar recipe and background colour. Everyone who shares a chat with you sees it live."
    updateAvatar(input: UpdateAvatarInput!): Viewer!
    "Saves your card and/or whether its link works for people who aren't signed in."
    updateCard(input: UpdateCardInput!): Card!
    "Marks the one-time welcome as seen, on every device."
    dismissWelcome: Viewer!

    "Opens your direct chat with someone. A new one is a message request: you can send one message, text only, until they accept."
    startDirect(username: String!): Conversation!
    "Recipient only. Accepting makes it an ordinary chat (returned); declining is final (returns null)."
    respondToRequest(conversationId: ID!, accept: Boolean!): Conversation
    "You're the only member at first: everyone else gets an invite."
    createGroup(name: String!, usernames: [String!]!): Conversation!
    "Invites people to the group. They join if they accept. Someone who declined can't be invited again."
    addMembers(conversationId: ID!, usernames: [String!]!): Conversation!
    "Join the group (returns it) or decline the invite (returns null)."
    respondToInvite(conversationId: ID!, accept: Boolean!): Conversation
    "Whoever sent the invite, or the group's owner, takes back a pending invite."
    cancelInvite(conversationId: ID!, userId: ID!): Conversation!
    renameGroup(conversationId: ID!, name: String!): Conversation!
    leaveGroup(conversationId: ID!): Boolean!
    "Group owners only. Their earlier messages stay."
    removeMember(conversationId: ID!, userId: ID!): Conversation!
    "Sets the chat's theme for everyone in it (JSON recipe). Null goes back to Classic."
    setChatTheme(conversationId: ID!, theme: String): Conversation!
    "Group chats: your own colour there, for everyone. Null goes back to automatic."
    setMemberColor(conversationId: ID!, color: String): Conversation!
    "Direct chats only: removes it from your list until something new happens in it."
    hideConversation(conversationId: ID!): Boolean!
    "Muted chats make no sound and aren't counted in the tab title."
    muteConversation(conversationId: ID!, muted: Boolean!): Conversation!
    "They can't message you, start a chat with you or add you to groups, and neither of you sees the other's presence or typing."
    blockUser(userId: ID!): User!
    unblockUser(userId: ID!): Boolean!

    "Stores a sealed message; the server can't read it. \`id\`: made by the sender: m_ and 16 random bytes in base64url (24 characters). Sending the same message again (same sealed bytes, signature, epoch, files and reply) under the same id returns the stored one; an id already used for anything else is refused. \`epoch\`: the number of the sender's own key for this chat, which must be ready, sealed to this browser's device, and the sender's latest ready one (otherwise CONFLICT, reason STALE_EPOCH: seal it again under the newer key). \`sealedBody\` (base64): nonce, ciphertext and tag, 284 to 16412 bytes, 28 over a multiple of 256. \`signature\` (base64, 4627 bytes): this device's ML-DSA-87 signature over the message. The sending device is the session's own. \`replyToId\`: a message in the same chat that this one replies to."
    sendMessage(
      id: ID!
      conversationId: ID!
      epoch: Int!
      sealedBody: String!
      signature: String!
      attachments: [AttachmentInput!]
      replyToId: ID
    ): Message!
    "Sets your reaction to a message, sealed (one per person; a new one replaces it). Null removes it. The server can't read the emoji: browsers check the reacting device's signature and open it."
    react(messageId: ID!, reaction: SealedReactionInput): Message!
    "Live connection only. Asks the online devices of this chat's members who has the attachment."
    requestMedia(attachmentId: ID!, part: MediaPart!): MediaRequest!
    "Live connection only. Asks this browser's own other online devices for a chat member's key for one epoch: history a device of this account wasn't there for. Returns the request id."
    requestHistory(conversationId: ID!, ownerId: ID!, epoch: Int!): ID!
    "Live connection only. Answers a history request with the epoch key re-wrapped for the asking device, signed by the answering device. The asking device checks the answerer is its own trusted device and that the key matches the epoch's commitment."
    sendHistory(input: HistoryAnswerInput!): Boolean!
    "Live connection only. Asks this browser's own other online devices to vouch for one of this account's removed devices: its key, signed by a device that trusted it. Returns the request id."
    requestDeviceVouch(deviceId: ID!): ID!
    "Live connection only. Answers a vouch request with the removed device's key and when this device saw it removed, signed by this device. The asking device checks the answerer is its own trusted, listed device."
    sendDeviceVouch(input: DeviceVouchInput!): Boolean!
    "Live connection only. Passes a WebRTC signal to a device taking part in a live media request."
    sendSignal(input: SignalInput!): Boolean!
    "Live connection only. Opens an in-memory relay to a holder when a direct connection isn't possible. Returns the relay id. The two browsers encrypt everything they send through it, with a key the server never sees."
    openRelay(requestId: ID!, holderPeerId: ID!): String!
    "Registers this browser's keys: its signing key (base64 ML-DSA-87 public key, 2592 bytes), and its KEM key (base64 MLKEM1024-P384 public key, 1665 bytes) with the signing key's signature over it (4627 bytes), both or neither. Everyone who can see your devices is told."
    registerDevice(publicKey: String!, kemPublicKey: String, kemSignature: String): Device!
    "For a device registered without a KEM key: publishes it, with its signature. This session's own device only; set once (the same key again changes nothing). Everyone who can see your devices is told."
    publishKemKey(id: ID!, kemPublicKey: String!, kemSignature: String!): Device!
    "Your own devices only. Its key is refused everywhere from then on. False when there was nothing to remove."
    removeDevice(id: ID!): Boolean!
    "A new generation of your key for a chat, made by this browser's device: the announcement it signed (base64, at most 40 KiB), the signature (base64, 4627 bytes), and the devices it's sealed to (active devices of members, with KEM keys, at most 256). The number must be the next one. Its envelopes follow with addKeyEnvelopes."
    createKeyEpoch(
      conversationId: ID!
      number: Int!
      announcement: String!
      signature: String!
      recipientDeviceIds: [ID!]!
    ): KeyEpoch!
    "Up to 16 envelopes for an epoch this browser's device made, each for a device it listed. The epoch is ready once every listed device has one."
    addKeyEnvelopes(epochId: ID!, envelopes: [KeyEnvelopeInput!]!): KeyEpoch!
    markRead(conversationId: ID!): Conversation!
    setTyping(conversationId: ID!): Boolean!
  }

  type Subscription {
    "One stream per signed-in user with everything that happens in their conversations."
    events: ChatEvent!
  }

  input SignUpInput {
    username: String!
    email: String!
    password: String!
    displayName: String
  }

  input SignInInput {
    "Username or email"
    identifier: String!
    password: String!
  }

  input UpdateProfileInput {
    displayName: String!
    avatarColor: String!
  }

  input UpdateAvatarInput {
    avatarColor: String!
    "Avatar recipe (JSON). Null goes back to the default character; leave it out to keep the current one."
    avatar: String
  }

  input UpdateCardInput {
    "Card recipe (JSON). Null goes back to the default card; leave it out to keep the current one."
    recipe: String
    "Signed-out visitors can open /@username. Leave it out to keep the current setting."
    shared: Boolean
  }

  "A person's card. Drawn by the client from its recipe and the person's avatar."
  type Card {
    "Same as the user's id."
    id: ID!
    user: User!
    "Card recipe (JSON). Null means the default card."
    recipe: String
    "Only on your own card: whether its link works for people who aren't signed in."
    shared: Boolean
  }

  "The signed-in user."
  type Viewer {
    id: ID!
    username: String!
    displayName: String!
    email: String!
    avatarColor: String!
    "Avatar recipe (JSON). Null means the default character."
    avatar: String
    "False until a new account closes the one-time welcome."
    welcomed: Boolean!
  }

  type User {
    id: ID!
    username: String!
    displayName: String!
    avatarColor: String!
    "Avatar recipe (JSON). Null means the default character."
    avatar: String
    online: Boolean!
    "Null when hidden from you (a block between you)."
    lastSeenAt: String
  }

  enum ConversationType {
    DIRECT
    GROUP
  }

  type Conversation {
    id: ID!
    type: ConversationType!
    "Display title for the viewer: the other person for DMs, the group name for groups."
    title: String!
    name: String
    members: [User!]!
    "The other person in a direct message."
    peer: User
    lastMessage: Message
    lastMessageAt: String!
    unreadCount: Int!
    createdAt: String!
    muted: Boolean!
    "You removed this direct chat from your list."
    hidden: Boolean!
    "Direct chats: you blocked the other person."
    blockedByMe: Boolean!
    "False in a direct chat where either of you blocked the other."
    canMessage: Boolean!
    "Groups: the member who can remove people."
    ownerId: ID
    "The newest reaction you made or one on your message, if newer than the last message."
    lastReaction: ReactionPreview
    "Chat theme recipe (JSON), the same for everyone in the chat. Null means Classic."
    theme: String
    "Who last changed the theme."
    themeSetBy: User
    "When the theme was last changed (ISO 8601)."
    themeSetAt: String
    "Groups: the colours members picked for themselves (the others are automatic)."
    memberColors: [MemberColor!]!
    "Direct chats: a message request that hasn't been accepted. Null for an ordinary chat."
    request: MessageRequest
    "Groups: people invited who haven't joined, pending or declined, oldest first."
    invites: [MemberInvite!]!
  }

  enum RequestState {
    PENDING
    DECLINED
  }

  enum InviteState {
    PENDING
    DECLINED
  }

  type MessageRequest {
    state: RequestState!
    "You started it, so the other person answers."
    sentByMe: Boolean!
    "When its one message was sent. Null: not yet (the other person can't see it)."
    sentAt: String
    respondedAt: String
  }

  "Someone invited to a group you're in."
  type MemberInvite {
    user: User!
    invitedBy: User!
    state: InviteState!
    createdAt: String!
    respondedAt: String
  }

  "An invite to a group you're not in yet: just enough to decide."
  type GroupInvite {
    "The group's conversation id."
    id: ID!
    conversationId: ID!
    name: String!
    invitedBy: User!
    members: [User!]!
    createdAt: String!
  }

  type MemberColor {
    userId: ID!
    "A colour slug."
    color: String!
  }

  "A message as the server holds it: routing data in the clear, the rest sealed. Browsers check the signature against the sending device's key they trust, then open the parts with the epoch key."
  type Message {
    id: ID!
    conversationId: ID!
    sender: User!
    "The device that sent it: the session's own when it was sent, stamped by the server."
    senderDeviceId: ID!
    "The number of the sender's key (their epoch for this chat) it is sealed under."
    epoch: Int!
    "Base64: the sealed body (the text and the sender's clock and count), padded."
    sealedBody: String!
    "Base64, 4627 bytes: the sending device's ML-DSA-87 signature."
    signature: String!
    attachments: [Attachment!]!
    createdAt: String!
    "The message this one replies to. Null when it isn't a reply."
    replyTo: Message
    "Its id, for checking the signature, which covers it. Present on a quoted message too, whose own replyTo isn't loaded."
    replyToId: ID
    "Who reacted with what, one per person, in the order they first reacted."
    reactions: [Reaction!]!
  }

  "A reaction as the server holds it: who and when in the clear, the emoji sealed. Browsers check the signature against the reacting device's key they trust, then open it with the reactor's epoch key, as the message it's listed under, in the chat they asked for."
  type Reaction {
    "The reaction id, made by the reacting browser and new for every change: its key and signature name it."
    id: ID!
    user: User!
    "The device that reacted: the session's own, stamped by the server."
    deviceId: ID!
    "The number of the reactor's key (their epoch for this chat) it is sealed under."
    epoch: Int!
    "Base64, 284 bytes: nonce, the emoji padded to 256 bytes, tag."
    sealedEmoji: String!
    "Base64, 4627 bytes: the reacting device's ML-DSA-87 signature."
    signature: String!
    "When this person last set their reaction (ISO 8601)."
    reactedAt: String!
  }

  "The reaction the chat list mentions: the newest one you made or one on your message, if newer than the last message. Sealed like any reaction: the browser opens it, as a reaction to \`message\`."
  type ReactionPreview {
    id: ID!
    user: User!
    deviceId: ID!
    epoch: Int!
    sealedEmoji: String!
    signature: String!
    message: Message!
    reactedAt: String!
  }

  "A reaction sealed by this browser (CRYPTO.md §3)."
  input SealedReactionInput {
    "Made by this browser, new for every change of reaction: r_ and 16 random bytes in base64url (24 characters)."
    id: ID!
    "The number of your own key for this chat it is sealed under: ready, sealed to this browser's device, and your latest ready one (otherwise CONFLICT, reason STALE_EPOCH: seal it again under the newer key)."
    epoch: Int!
    "Base64, 284 bytes: nonce, the emoji padded to 256 bytes, tag."
    sealedEmoji: String!
    "Base64, 4627 bytes: this device's ML-DSA-87 signature over the reaction."
    signature: String!
  }

  enum AttachmentKind {
    IMAGE
    VIDEO
  }

  "A file's kind and sizes, which the server limits, and its sealed details. The bytes travel device to device and are never stored on the server."
  type Attachment {
    id: ID!
    kind: AttachmentKind!
    "The file's size in bytes."
    size: Int!
    "A video's poster size in bytes. Null for a photo."
    posterSize: Int
    "Base64: the file's details (type, name, dimensions, hashes, blurred preview), padded and sealed."
    sealed: String!
  }

  input AttachmentInput {
    kind: AttachmentKind!
    size: Int!
    "Required for a video, null for a photo."
    posterSize: Int
    "Base64: the sealed details, 284 to 4124 bytes, 28 over a multiple of 256."
    sealed: String!
  }

  type IceServer {
    urls: [String!]!
    username: String
    credential: String
  }

  type MediaConfig {
    enabled: Boolean!
    relay: Boolean!
    maxAttachments: Int!
    maxImageBytes: Int!
    maxVideoBytes: Int!
    iceServers: [IceServer!]!
  }

  type MessagePage {
    messages: [Message!]!
    hasMore: Boolean!
  }

  union ChatEvent =
    | MessageAdded
    | ConversationUpdated
    | TypingStarted
    | PresenceChanged
    | MediaRequested
    | MediaSignal
    | HistoryRequested
    | HistoryOffered
    | DeviceVouchRequested
    | DeviceVouchOffered
    | UserUpdated
    | ReactionChanged
    | InviteChanged
    | RequestAnswered
    | DeviceAdded
    | DeviceUpdated
    | DeviceRemoved

  type MessageAdded {
    conversationId: ID!
    message: Message!
  }

  "Something about a conversation changed (created, renamed, members, read state). \`conversation\` is null if you are no longer a member."
  type ConversationUpdated {
    conversationId: ID!
    conversation: Conversation
  }

  "Your invite to this group changed. \`invite\` is null once it's gone (answered, cancelled, or the group is gone)."
  type InviteChanged {
    conversationId: ID!
    invite: GroupInvite
  }

  "Someone answered your message request or your invite to a group."
  type RequestAnswered {
    conversationId: ID!
    kind: ConversationType!
    "The group's name, for invites."
    groupName: String
    user: User!
    accepted: Boolean!
  }

  "Someone's reaction to a message in this chat was added, changed or removed."
  type ReactionChanged {
    conversationId: ID!
    message: Message!
  }

  "Someone's name or avatar changed (you, or someone who shares a chat with you)."
  type UserUpdated {
    user: User!
  }

  type TypingStarted {
    conversationId: ID!
    user: User!
  }

  type MediaRequested {
    requestId: ID!
    conversationId: ID!
    attachmentId: ID!
    part: MediaPart!
    fromUserId: ID!
    fromPeerId: ID!
    "The requesting tab's device: its key must sign the handshake."
    fromDeviceId: ID!
  }

  type MediaSignal {
    requestId: ID!
    type: SignalType!
    payload: String!
    fromUserId: ID!
    fromPeerId: ID!
    "The sending tab's device: its key must sign the handshake."
    fromDeviceId: ID!
  }

  "Live connection only: one of your own devices asks another of yours for an epoch key it wasn't sealed (history on a new device)."
  type HistoryRequested {
    requestId: ID!
    conversationId: ID!
    ownerId: ID!
    epoch: Int!
    fromUserId: ID!
    fromPeerId: ID!
    "The asking tab's device: the answer is sealed to this device's KEM key."
    fromDeviceId: ID!
  }

  "Live connection only: your other device's answer: the epoch key re-wrapped for the asking device, signed by the answering device."
  type HistoryOffered {
    requestId: ID!
    conversationId: ID!
    ownerId: ID!
    epoch: Int!
    "Base64, 1725 bytes: the epoch key sealed to the asking device's KEM key."
    envelope: String!
    "Base64, 4627 bytes: the answering device's ML-DSA-87 signature over the history binding and envelope."
    signature: String!
    fromUserId: ID!
    fromPeerId: ID!
    "The answering tab's device, stamped by the server: checked against this account's trusted devices."
    fromDeviceId: ID!
  }

  "Live connection only: one of your own devices asks another of yours to vouch for one of your removed devices it never saw."
  type DeviceVouchRequested {
    requestId: ID!
    "The removed device to vouch for."
    deviceId: ID!
    fromUserId: ID!
    fromPeerId: ID!
    "The asking tab's device: the statement names it."
    fromDeviceId: ID!
  }

  "Live connection only: your other device's answer: the removed device's key and when it saw it removed, signed by the answering device."
  type DeviceVouchOffered {
    requestId: ID!
    deviceId: ID!
    "Base64, 2592 bytes: the removed device's ML-DSA-87 public key as the answering device kept it."
    publicKey: String!
    "When the answering device learned of the removal, by its clock (ms, as digits)."
    removedAt: String!
    "Base64, 4627 bytes: the answering device's ML-DSA-87 signature over the vouch statement."
    signature: String!
    fromUserId: ID!
    fromPeerId: ID!
    "The answering tab's device, stamped by the server: checked against this account's trusted devices."
    fromDeviceId: ID!
  }

  input DeviceVouchInput {
    requestId: ID!
    toPeerId: ID!
    "Base64, 2592 bytes: the removed device's public key."
    publicKey: String!
    "When this device learned of the removal (ms, as digits)."
    removedAt: String!
    "Base64, 4627 bytes: this device's ML-DSA-87 signature over the vouch statement."
    signature: String!
  }

  input HistoryAnswerInput {
    requestId: ID!
    toPeerId: ID!
    "Base64, 1725 bytes: the epoch key sealed to the asking device's KEM key."
    envelope: String!
    "Base64, 4627 bytes: this device's ML-DSA-87 signature over the history binding and envelope."
    signature: String!
  }

  "A device was registered by you or by someone who shares a chat, request or invite with you."
  type DeviceAdded {
    device: Device!
  }

  "A device registered without a KEM key published one. Nothing else about a device ever changes."
  type DeviceUpdated {
    device: Device!
  }

  type DeviceRemoved {
    userId: ID!
    deviceId: ID!
  }

  type PresenceChanged {
    userId: ID!
    online: Boolean!
    lastSeenAt: String
  }
`;

export const schema = makeExecutableSchema({ typeDefs, resolvers });
