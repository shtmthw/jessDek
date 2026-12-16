import { useApolloClient, useMutation, useQuery } from '@apollo/client';
import {
  ArrowLeft,
  Ban,
  Bell,
  BellOff,
  Info,
  MessageSquareOff,
  MoreHorizontal,
  Palette,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
} from 'react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { Avatar } from '@/components/Avatar';
import { Button, buttonClass } from '@/components/Button';
import { Menu, MenuItem, MenuSeparator } from '@/components/Menu';
import { Skeleton } from '@/components/Skeleton';
import { refreshDevices } from '@/features/devices';
import { DeviceError } from '@/features/devices/api';
import { DeviceNotices } from '@/features/devices/DeviceNotices';
import { useMediaConfig } from '@/features/media/config';
import { PrepareError, type PreparedAttachment } from '@/features/media/prepare';
import type { Shown } from '@/features/messages/open';
import { forgetSealed, sendSealed, sentAs as rememberSent } from '@/features/messages/send';
import { useShownMap } from '@/features/messages/useShown';
import * as mediaStore from '@/features/media/store';
import { addFiles, trackUnsent, type TrayItem } from '@/features/media/trayStore';
import { cn } from '@/lib/cn';
import { COMPOSER_ID } from '@/lib/keys';
import {
  CONVERSATIONS,
  MARK_READ,
  MESSAGES,
  SEND_MESSAGE,
  SET_TYPING,
  type Message,
  type ReplyTo,
} from '@/lib/gql';
import { useIsDesktop } from '@/lib/media';
import { newMessageId } from '@/lib/messageId';
import { easeOut, exit, spring } from '@/lib/motion';
import { formatLastSeen } from '@/lib/time';
import { getActiveConversation, setActiveConversation } from '../realtime/active';
import { applyMessage } from '../realtime/EventsProvider';
import { useTypers } from '../realtime/typing';
import { useViewer } from '../session/ViewerProvider';
import { Composer } from './Composer';
import { GroupInfoDialog } from './GroupInfoDialog';
import type { ComponentProps } from 'react';
import { DropOverlay } from './media/DropOverlay';
import { fromAttachment, fromTray } from './media/items';
import type { ViewerEntry } from './media/MediaViewer';
import { OpenMediaContext } from './media/ViewerContext';
import { useFileDrop } from './media/useFileDrop';
import { useChatActions } from './useChatActions';
import { MessageList, type DisplayMessage } from './MessageList';
import { useOpenCard } from '../card/CardDialogProvider';
import { useReact } from './reactions/useReact';
import { toReplyTo } from './replies/quote';
import { getReply, setReply, useReply } from './replies/replyStore';
import { ChatThemeProvider, ChatWallpaper } from '../theme/ChatWallpaper';
import { canSendRequest, isIncomingRequest } from '../requests/inbox';
import { IncomingRequestBar, RequestHint, SentRequestBar } from '../requests/RequestBars';
import { themeChangeText } from '../theme/notice';
import { parseTheme, themeSpec, type ThemeSpec } from '../theme/recipe';
import { assignMemberColors, memberVars, themeVars } from '../theme/resolve';

// The theme sheet is its own chunk, loaded the first time it opens.
const ThemeSheet = lazy(() =>
  import('../theme/ThemeSheet').then((m) => ({ default: m.ThemeSheet })),
);

// The viewer is its own chunk, loaded as soon as a chat has something to open. It's kept out of
// React.lazy on purpose: a suspended first open leaves the tile's spot empty for React's 300 ms
// reveal throttle before the picture can grow out of it.
type ViewerComponent = ComponentType<ComponentProps<typeof import('./media/MediaViewer').default>>;
let loadedViewer: ViewerComponent | null = null;
const loadViewer = () =>
  import('./media/MediaViewer').then((m) => (loadedViewer = m.default as ViewerComponent));

const PAGE_SIZE = 30;
/** Jumping to a quoted message loads at most this many older pages looking for it. */
const JUMP_PAGES = 20;
const JUMP_PAGE_SIZE = 50;
const TYPING_THROTTLE_MS = 2500;
/** The longest the first page waits for its messages to open before showing what it has. */
const FIRST_OPEN_MAX_MS = 2000;

interface PendingMessage {
  /** Made here (`newMessageId`) and kept by the stored message, so a retry never sends it twice. */
  id: string;
  body: string;
  createdAt: string;
  status: 'sending' | 'failed' | 'sent';
  /** Photos and videos from the tray. They arrive with the message and belong to it from here on. */
  attachments?: TrayItem[];
  /** Same files, once resized and hashed. Known only after preparing, and before the send. */
  prepared?: PreparedAttachment[];
  /** The message this one replies to, shown as a quote while the send is in flight. */
  replyTo?: ReplyTo;
}

/** A real message as the timeline draws it (server attachments become tiles). */
/*
 * Cached per message object and answer: Apollo keeps an unchanged message's object across updates,
 * so it keeps its display object too, and its memoised row in the list doesn't re-render. What
 * opening found (`shown`, features/messages/open.ts) is what the screen shows: nothing until it's
 * known, a reason when the message can't be shown.
 */
const displayed = new WeakMap<Message, { shown: Shown | undefined; display: DisplayMessage }>();
const toDisplay = (m: Message, shown: Shown | undefined): DisplayMessage => {
  const known = displayed.get(m);
  if (known && known.shown === shown) return known.display;
  const display: DisplayMessage = {
    ...m,
    body: shown?.ok ? shown.text : '',
    // A file's real shape is sealed with it: a blank 4:3 tile until the message is opened.
    attachments:
      m.attachments.length && (shown === undefined || shown.ok)
        ? m.attachments.map((a, i) => fromAttachment(a, shown?.ok ? shown.files[i] : undefined))
        : undefined,
    opening: shown === undefined ? true : undefined,
    unreadable: shown && !shown.ok ? shown.reason : undefined,
  };
  displayed.set(m, { shown, display });
  return display;
};
/** A message you sent from this view. Cached like `toDisplay`. */
const sentAs = new WeakMap<DisplayMessage, DisplayMessage>();
const asSent = (shown: DisplayMessage): DisplayMessage => {
  let d = sentAs.get(shown);
  if (!d) sentAs.set(shown, (d = { ...shown, status: 'sent' }));
  return d;
};

/** Once the server has a message, keeps its files on this device for others to fetch. */
const keepFiles = (prepared: PreparedAttachment[], conversationId: string) =>
  Promise.all(
    prepared.flatMap((a) => [
      mediaStore.persist(a.digest, conversationId, 'sent'),
      a.kind === 'VIDEO' ? mediaStore.persist(a.poster.digest, conversationId, 'sent') : undefined,
    ]),
  ).catch(() => undefined); // out of space: it stays shareable from memory for this session

const isWindowActive = () => document.visibilityState === 'visible' && document.hasFocus();
const firstName = (name: string) => name.split(' ')[0] ?? name;

function typingLabel(names: string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return `${firstName(names[0]!)} is typing`;
  if (names.length === 2) return `${firstName(names[0]!)} and ${firstName(names[1]!)} are typing`;
  return `${names.length} people are typing`;
}

function NotFound() {
  return (
    <motion.div
      className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={spring.soft}
    >
      <div className="mb-2 inline-flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <MessageSquareOff className="size-5" />
      </div>
      <p className="font-semibold">This conversation isn’t available</p>
      <p className="max-w-xs text-sm text-muted-foreground">
        It may have been deleted, or you’re no longer a member.
      </p>
      <Link to="/" className={buttonClass('secondary', 'md', 'mt-3')}>
        Back to chats
      </Link>
    </motion.div>
  );
}

function MessagesSkeleton() {
  return (
    <div className="chat-column flex flex-1 flex-col justify-end gap-2 pb-4" aria-busy>
      <Skeleton className="h-10 w-52 rounded-[20px]" />
      <Skeleton className="h-10 w-72 rounded-[20px] rounded-tl-md" />
      <Skeleton className="ml-auto mt-3 h-10 w-44 rounded-[20px]" />
      <Skeleton className="h-10 w-60 rounded-[20px]" />
      <Skeleton className="ml-auto mt-3 h-10 w-64 rounded-[20px]" />
    </div>
  );
}

export function ChatView() {
  const { id = '' } = useParams();
  // Remount per conversation so scroll position, drafts and pending sends never leak between chats.
  return <ChatScreen key={id} id={id} />;
}

function ChatScreen({ id }: { id: string }) {
  const viewer = useViewer();
  const client = useApolloClient();
  const desktop = useIsDesktop();
  const [infoOpen, setInfoOpen] = useState(false);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [lightbox, setLightbox] = useState<{ messageId: string; index: number } | null>(null);
  const mediaEnabled = useMediaConfig()?.enabled !== false;
  const actions = useChatActions();
  const openCard = useOpenCard();
  const queue = useRef<Promise<void>>(Promise.resolve());
  const lastTypingPing = useRef(0);
  /** The ids of everything sent from this view. */
  const sentHere = useRef(new Set<string>());
  const replyTo = useReply(id);
  const react = useReact(id);
  const [jump, setJump] = useState<{ id: string; nonce: number } | null>(null);
  const [themeOpen, setThemeOpenState] = useState(false);
  /** Mounted from the first open on, so the sheet can animate out. */
  const [themeMounted, setThemeMounted] = useState(false);
  const setThemeOpen = useCallback((open: boolean) => {
    if (open) setThemeMounted(true);
    setThemeOpenState(open);
  }, []);
  /** The theme being tried in the theme sheet, shown in the chat until it's set or dropped. */
  const [trying, setTrying] = useState<ThemeSpec | null>(null);

  const { data: list, loading: listLoading } = useQuery(CONVERSATIONS, {
    fetchPolicy: 'cache-first',
  });
  const conversation = list?.conversations.find((c) => c.id === id);

  // First sight of the people in this chat happens now, not when a photo first needs them: the
  // devices they have at this moment are the ones this browser trusts (CNSA_PLAN.md §4). Later
  // opens just look for new ones (the store throttles repeats).
  const otherIds = useMemo(
    () => (conversation?.members ?? []).filter((m) => m.id !== viewer.id).map((m) => m.id),
    [conversation?.members, viewer.id],
  );
  const otherKey = otherIds.join(',');
  useEffect(() => {
    const ids = otherKey ? otherKey.split(',') : [];
    let live = true;
    void (async () => {
      for (const userId of ids) {
        if (!live) return;
        await refreshDevices(userId).catch(() => undefined);
      }
    })();
    return () => {
      live = false;
    };
  }, [otherKey]);

  // The chat's theme (or the one being tried), and in groups each member's colour.
  const savedTheme = conversation?.theme ?? null;
  const spec = useMemo(() => trying ?? themeSpec(parseTheme(savedTheme)), [trying, savedTheme]);
  const themeStyle = useMemo(() => themeVars(spec) as CSSProperties, [spec]);
  const members = conversation?.members;
  const picked = conversation?.memberColors;
  const groupChat = conversation?.type === 'GROUP';
  const memberStyle = useMemo(() => {
    if (!groupChat || !members) return undefined;
    const colors = assignMemberColors(
      members.map((m) => m.id),
      picked ?? [],
      spec.accent,
    );
    const cache = new Map<string, CSSProperties>();
    return (userId: string) => {
      const color = colors.get(userId);
      if (!color) return undefined;
      let style = cache.get(color);
      if (!style) cache.set(color, (style = memberVars(spec, color) as CSSProperties));
      return style;
    };
  }, [groupChat, members, picked, spec]);

  const { data, error, fetchMore, loading } = useQuery(MESSAGES, {
    variables: { conversationId: id, limit: PAGE_SIZE },
    fetchPolicy: 'cache-and-network',
    nextFetchPolicy: 'cache-first',
    skip: !conversation,
  });
  const [sendMessage] = useMutation(SEND_MESSAGE);
  const [setTyping] = useMutation(SET_TYPING);
  const [markRead] = useMutation(MARK_READ);
  const [loadingMore, setLoadingMore] = useState(false);
  const typers = useTypers(id);
  const typingNames = useMemo(() => typers.map((t) => t.name), [typers]);

  // Remember how much was unread when the chat opened, before marking it read clears the count.
  const unreadAtOpen = useRef<number | null>(null);
  if (unreadAtOpen.current === null && conversation)
    unreadAtOpen.current = conversation.unreadCount;

  // Tell the realtime layer which chat is open so incoming messages here count as read.
  useEffect(() => {
    setActiveConversation(id);
    return () => {
      if (getActiveConversation() === id) setActiveConversation(null);
    };
  }, [id]);

  // Mark as read while the chat is on screen and the window is active.
  const unread = conversation?.unreadCount ?? 0;
  const [active, setActive] = useState(isWindowActive);
  useEffect(() => {
    const update = () => setActive(isWindowActive());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  useEffect(() => {
    if (unread > 0 && active)
      void markRead({ variables: { conversationId: id } }).catch(() => undefined);
  }, [unread, active, id, markRead]);

  const messages = useMemo(() => data?.messages.messages ?? [], [data]);
  const hasMore = data?.messages.hasMore ?? false;
  // What each stored message says, once checked and opened (features/messages/open.ts). The first
  // page is shown all at once, when every message has an answer, so the list doesn't reflow as
  // thirty messages fill in one by one; a slow answer doesn't hold it for more than a moment.
  const answers = useShownMap(id, messages);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened || !data) return;
    if (messages.every((m) => answers.has(m.id))) return setOpened(true);
    const t = setTimeout(() => setOpened(true), FIRST_OPEN_MAX_MS);
    return () => clearTimeout(t);
  }, [opened, data, messages, answers]);

  // Where the unread messages began when you opened the chat (fixed for the visit).
  const firstUnread = useRef<string | undefined | null>(null);
  if (firstUnread.current === null && data) {
    const count = unreadAtOpen.current ?? 0;
    const fromOthers = messages.filter((m) => m.sender.id !== viewer.id);
    firstUnread.current =
      count > 0 ? fromOthers[Math.max(0, fromOthers.length - count)]?.id : undefined;
  }

  // Real history plus your sends in flight. A send has the same id before and after it's stored, so
  // it never shows twice, whichever arrives first: the send's answer or the live echo of it.
  // Your own message stays as you wrote it until its stored row has an answer: the live echo can
  // arrive before the send's answer, and its row would show blank while it opened.
  const { display, onScreen } = useMemo(() => {
    /** Your sends from this view that are in the list, with an answer. */
    const onScreen = new Set<string>();
    const waiting = new Set(pending.map((p) => p.id));
    const out: DisplayMessage[] = [];
    for (const m of messages) {
      const answer = answers.get(m.id);
      if (!sentHere.current.has(m.id)) {
        out.push(toDisplay(m, answer));
        continue;
      }
      if (!answer && waiting.has(m.id)) continue; // the pending bubble below shows it
      onScreen.add(m.id);
      out.push(asSent(toDisplay(m, answer)));
    }
    const sender = {
      id: viewer.id,
      displayName: viewer.displayName,
      avatarColor: viewer.avatarColor,
      avatar: viewer.avatar ?? null,
    };
    for (const p of pending) {
      if (onScreen.has(p.id)) continue;
      out.push({
        id: p.id,
        body: p.body,
        createdAt: p.createdAt,
        sender,
        status: p.status === 'failed' ? 'failed' : 'sending',
        preparing: p.attachments && !p.prepared ? true : undefined,
        attachments: p.attachments?.map((item, i) => fromTray(item, p.prepared?.[i])),
        replyTo: p.replyTo ?? null,
        reactions: [],
      });
    }
    return { display: out, onScreen };
  }, [messages, answers, pending, viewer]);

  // The echo of your own send, before its answer: this browser sealed it, so it needs no opening
  // (sentAs remembers it only if the stored bytes are the ones sealed here).
  useEffect(() => {
    for (const m of messages)
      if (sentHere.current.has(m.id) && !answers.has(m.id)) rememberSent(id, m);
  }, [messages, answers, id]);

  // Forget pending entries once their real message is on screen. That can be the only sign that a
  // send worked (its answer was lost), so its files are kept from here too.
  useEffect(() => {
    const stored = pending.filter((p) => onScreen.has(p.id));
    if (!stored.length) return;
    for (const p of stored) if (p.prepared) void keepFiles(p.prepared, id);
    setPending((list) => list.filter((p) => !onScreen.has(p.id)));
  }, [onScreen, pending, id]);

  const loadMore = useCallback(() => {
    const oldest = messages[0];
    if (!oldest || loadingMore) return;
    setLoadingMore(true);
    fetchMore({ variables: { conversationId: id, before: oldest.id, limit: PAGE_SIZE } })
      .catch(() => toast.error('Couldn’t load earlier messages'))
      .finally(() => setLoadingMore(false));
  }, [messages, loadingMore, fetchMore, id]);

  /** Your files are held for others to download while the send is in flight. */
  function holdForSharing(prepared: PreparedAttachment[]) {
    for (const a of prepared) {
      mediaStore.holdInMemory(a.digest, a.file, id);
      if (a.kind === 'VIDEO') {
        mediaStore.holdInMemory(a.poster.digest, a.poster.blob, id, true);
        mediaStore.registerUrl(a.poster.digest, a.previewUrl); // the bubble keeps the same picture
      } else mediaStore.registerUrl(a.digest, a.previewUrl);
    }
  }

  async function dispatch(messageId: string, body: string, items?: TrayItem[], replyTo?: ReplyTo) {
    try {
      let prepared: PreparedAttachment[] | undefined;
      if (items?.length) {
        prepared = await Promise.all(items.map((i) => i.done));
        holdForSharing(prepared);
        setPending((p) => p.map((x) => (x.id === messageId ? { ...x, prepared } : x)));
      }
      // Sealed once under this id: a retry sends the same bytes, unless the key they went under was
      // replaced (features/messages/send.ts).
      const { data: sent } = await sendSealed(
        {
          id: messageId,
          conversationId: id,
          text: body,
          replyToId: replyTo?.id ?? null,
          files: prepared ?? [],
        },
        (sealed) =>
          sendMessage({
            variables: {
              id: messageId,
              conversationId: id,
              ...sealed,
              replyToId: replyTo?.id ?? null,
            },
          }),
      );
      if (!sent) return;
      rememberSent(id, sent.sendMessage);
      forgetSealed(messageId);
      setPending((p) => p.map((x) => (x.id === messageId ? { ...x, status: 'sent' } : x)));
      // Its files are kept once it's on screen (the effect above), not here as well.
      applyMessage(client, viewer.id, sent.sendMessage);
    } catch (err) {
      // Keys that can't be made (too many devices in the chat, or too many new keys for now) say
      // why; other key errors aren't worded for people.
      const message =
        err instanceof PrepareError ||
        (err instanceof DeviceError &&
          (err.code === 'TOO_MANY_DEVICES' || err.code === 'RATE_LIMITED'))
          ? err.message
          : (err as { graphQLErrors?: Array<{ message: string }> }).graphQLErrors?.[0]?.message;
      if (message) toast.error(message);
      setPending((p) => p.map((x) => (x.id === messageId ? { ...x, status: 'failed' } : x)));
    } finally {
      if (items?.length) trackUnsent(-1);
    }
  }

  // Sends are queued so messages reach the server in the order they were typed.
  const enqueue = (messageId: string, body: string, items?: TrayItem[], replyTo?: ReplyTo) => {
    if (items?.length) trackUnsent(1);
    queue.current = queue.current.then(() => dispatch(messageId, body, items, replyTo));
  };

  /** `replyTo`: the message this one quotes (a reply). */
  function send(body: string, items?: TrayItem[], replyTo?: ReplyTo) {
    lastTypingPing.current = 0; // the next keystroke should announce typing again
    const messageId = newMessageId();
    sentHere.current.add(messageId);
    setPending((p) => [
      ...p,
      {
        id: messageId,
        body,
        status: 'sending',
        createdAt: new Date().toISOString(),
        attachments: items?.length ? items : undefined,
        replyTo,
      },
    ]);
    enqueue(messageId, body, items, replyTo);
  }

  /** The composer's send: a reply if one is being written, which it then lets go of. */
  function sendFromComposer(body: string, items?: TrayItem[]) {
    const quote = getReply(id);
    if (quote) setReply(id, null);
    send(body, items, quote ?? undefined);
  }

  function startReply(messageId: string) {
    const original = messages.find((m) => m.id === messageId);
    if (!original) return;
    setReply(id, toReplyTo(original));
    // Straight to the message box, like starting to type.
    requestAnimationFrame(() => document.getElementById(COMPOSER_ID)?.focus());
  }

  /** Brings a quoted message into view, loading older history until it's there. */
  async function jumpTo(messageId: string) {
    const show = () => setJump((j) => ({ id: messageId, nonce: (j?.nonce ?? 0) + 1 }));
    if (messages.some((m) => m.id === messageId)) return show();
    let oldest = messages[0]?.id;
    let more = hasMore;
    setLoadingMore(true);
    try {
      for (let page = 0; page < JUMP_PAGES && more && oldest; page++) {
        const res = await fetchMore({
          variables: { conversationId: id, before: oldest, limit: JUMP_PAGE_SIZE },
        });
        const got = res.data.messages;
        if (got.messages.some((m) => m.id === messageId)) {
          // Let the new history render before scrolling to it.
          requestAnimationFrame(show);
          return;
        }
        oldest = got.messages[0]?.id;
        more = got.hasMore;
      }
      toast('That message is too far back to show here');
    } catch {
      toast.error('Couldn’t load earlier messages');
    } finally {
      setLoadingMore(false);
    }
  }

  /** Sends it again under the same id: if the first try did reach the server, it's still one message. */
  function retry(messageId: string) {
    const item = pending.find((p) => p.id === messageId);
    if (!item) return;
    setPending((p) => p.map((x) => (x.id === messageId ? { ...x, status: 'sending' } : x)));
    enqueue(messageId, item.body, item.attachments, item.replyTo);
  }

  function discard(messageId: string) {
    const item = pending.find((p) => p.id === messageId);
    for (const a of item?.prepared ?? []) {
      mediaStore.releaseMemory(a.digest);
      if (a.kind === 'VIDEO') mediaStore.releaseMemory(a.poster.digest);
    }
    for (const i of item?.attachments ?? []) if (i.previewUrl) URL.revokeObjectURL(i.previewUrl);
    forgetSealed(messageId);
    setPending((p) => p.filter((x) => x.id !== messageId));
  }

  function typingPing() {
    const now = Date.now();
    if (now - lastTypingPing.current < TYPING_THROTTLE_MS) return;
    lastTypingPing.current = now;
    void setTyping({ variables: { conversationId: id } }).catch(() => undefined);
  }

  // Every photo and video loaded in this chat, oldest first, for the viewer.
  const viewerEntries = useMemo<ViewerEntry[]>(
    () =>
      display.flatMap((m) =>
        (m.attachments ?? []).map((item) => ({
          item,
          messageId: m.id,
          senderName: m.sender.displayName,
          senderColor: m.sender.avatarColor,
          senderAvatar: m.sender.avatar ?? null,
          createdAt: m.createdAt,
          caption: m.body,
        })),
      ),
    [display],
  );
  const viewerIndex = lightbox
    ? viewerEntries.findIndex((e) => e.messageId === lightbox.messageId) + lightbox.index
    : -1;
  function stepViewer(flat: number) {
    const entry = viewerEntries[flat];
    if (!entry) return;
    const first = viewerEntries.findIndex((e) => e.messageId === entry.messageId);
    setLightbox({ messageId: entry.messageId, index: flat - first });
  }

  // Warm the viewer's code as soon as there's something to open, so the first tap isn't a wait.
  const hasMedia = viewerEntries.length > 0;
  const [Viewer, setViewer] = useState<ViewerComponent | null>(() => loadedViewer);
  useEffect(() => {
    if (hasMedia && !Viewer) void loadViewer().then((v) => setViewer(() => v));
  }, [hasMedia, Viewer]);
  const openMedia = (messageId: string, index: number) => {
    if (Viewer) return setLightbox({ messageId, index });
    // Tapped before the code arrived (slow network): open as soon as it's here.
    void loadViewer().then((v) => {
      setViewer(() => v);
      setLightbox({ messageId, index });
    });
  };

  const drop = useFileDrop((files) => {
    if (mediaEnabled) addFiles(id, files);
  });

  if (!conversation) {
    if (listLoading) {
      return (
        <div className="flex h-full flex-col">
          <div className="flex h-16 items-center gap-3 border-b border-border px-4">
            <Skeleton className="size-10 rounded-full" />
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-32" />
              <Skeleton className="h-3 w-20" />
            </div>
          </div>
          <MessagesSkeleton />
        </div>
      );
    }
    return <NotFound />;
  }

  const isGroup = conversation.type === 'GROUP';
  const peer = conversation.peer;
  const typingText = typingLabel(typingNames);
  // A message request isn't a chat yet: no presence, no photos, no menu extras.
  const request = conversation.request;
  const incoming = isIncomingRequest(conversation);
  // Your request's one message: the composer locks as soon as it's on its way.
  const writingRequest =
    canSendRequest(conversation) && !pending.some((p) => p.status !== 'failed');
  const pendingInvites = conversation.invites.filter((i) => i.state === 'PENDING').length;
  const subtitle = isGroup
    ? `${conversation.members.length} members${pendingInvites ? ` · ${pendingInvites} invited` : ''}`
    : request
      ? 'Message request'
      : conversation.blockedByMe
        ? 'Blocked'
        : peer?.online
          ? 'Online'
          : peer?.lastSeenAt
            ? formatLastSeen(peer.lastSeenAt)
            : '';

  const identity = (
    <>
      <Avatar
        name={conversation.title}
        color={peer?.avatarColor}
        avatar={peer?.avatar}
        online={request ? undefined : peer?.online}
        group={isGroup}
      />
      <div className="min-w-0">
        <h1 className="truncate text-[15px] font-semibold leading-5 tracking-tight">
          {conversation.title}
        </h1>
        <p className="grid h-4 overflow-hidden text-xs leading-4" aria-live="polite">
          <AnimatePresence initial={false}>
            <motion.span
              key={typingText ? 'typing' : 'status'}
              className={cn(
                'col-start-1 row-start-1 truncate',
                typingText ? 'font-medium text-brand-text' : 'text-muted-foreground',
              )}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6, transition: exit.fast }}
              transition={spring.snappy}
            >
              {typingText ?? subtitle}
            </motion.span>
          </AnimatePresence>
        </p>
      </div>
    </>
  );

  const empty = (
    <motion.div
      className="m-auto flex flex-col items-center gap-1 py-10 text-center"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={spring.soft}
    >
      <Avatar
        name={conversation.title}
        color={peer?.avatarColor}
        avatar={peer?.avatar}
        group={isGroup}
        size="lg"
      />
      <p className="mt-3 text-[17px] font-semibold tracking-tight">
        {isGroup ? `Welcome to ${conversation.title}` : `Say hi to ${conversation.title}`}
      </p>
      <p className="max-w-xs text-sm text-muted-foreground">
        {writingRequest
          ? `Your first message reaches ${firstName(conversation.title)} as a request.`
          : 'Messages you send here show up instantly.'}
      </p>
      <Button variant="outline" size="sm" className="mt-4 rounded-full" onClick={() => send('👋')}>
        <span aria-hidden>👋</span> Wave hello
      </Button>
    </motion.div>
  );

  const noticeText = themeChangeText(conversation, viewer.id);
  const notice =
    noticeText && conversation.themeSetAt
      ? {
          at: conversation.themeSetAt,
          text: noticeText,
          onChange: conversation.canMessage ? () => setThemeOpen(true) : undefined,
        }
      : null;

  const intro = (
    <div className="flex flex-col items-center gap-1 pb-4 pt-8 text-center">
      <Avatar
        name={conversation.title}
        color={peer?.avatarColor}
        avatar={peer?.avatar}
        group={isGroup}
        size="lg"
      />
      <p className="mt-2 font-semibold tracking-tight">{conversation.title}</p>
      <p className="text-xs text-muted-foreground">
        {isGroup
          ? `This is the start of ${conversation.title}`
          : 'This is the start of the conversation'}
      </p>
    </div>
  );

  return (
    <ChatThemeProvider value={{ spec }}>
      <motion.section
        className="relative flex h-full min-h-0 flex-col"
        aria-label={`Chat with ${conversation.title}`}
        data-chat-theme={spec.classic ? undefined : spec.id}
        data-bubble-style={spec.bubble}
        style={themeStyle}
        {...(mediaEnabled && !request ? drop.handlers : {})}
        initial={desktop ? { opacity: 0 } : false}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.2, ease: easeOut }}
      >
        <header className="relative z-20 flex h-[calc(4rem+env(safe-area-inset-top))] shrink-0 items-center gap-1 border-b border-border/80 bg-background px-2 pt-[env(safe-area-inset-top)] md:px-4">
          <Link
            to="/"
            aria-label="Back to chats"
            className="inline-flex size-11 items-center justify-center rounded-xl text-foreground transition-colors hover:bg-muted md:hidden"
          >
            <ArrowLeft className="size-5" />
          </Link>
          {isGroup ? (
            <button
              type="button"
              onClick={() => setInfoOpen(true)}
              className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-1.5 py-1.5 text-left transition-colors hover:bg-muted/70"
            >
              {identity}
            </button>
          ) : peer ? (
            <button
              type="button"
              onClick={() => openCard(peer)}
              aria-label={`${conversation.title}, see their card`}
              className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-1.5 py-1.5 text-left transition-colors hover:bg-muted/70"
            >
              {identity}
            </button>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-3 px-1.5 py-1.5">{identity}</div>
          )}
          {conversation.muted ? (
            <BellOff className="size-4 shrink-0 text-muted-foreground" aria-label="Muted" />
          ) : null}
          <Menu
            trigger={
              <Button variant="ghost" size="icon" aria-label="Chat options" title="Chat options">
                <MoreHorizontal className="size-5" />
              </Button>
            }
          >
            {isGroup ? (
              <MenuItem icon={Info} onSelect={() => setInfoOpen(true)}>
                Group info
              </MenuItem>
            ) : null}
            {conversation.canMessage ? (
              <MenuItem icon={Palette} onSelect={() => setThemeOpen(true)}>
                Theme
              </MenuItem>
            ) : null}
            <MenuItem
              icon={conversation.muted ? Bell : BellOff}
              onSelect={() => void actions.mute(conversation, !conversation.muted)}
            >
              {conversation.muted ? 'Unmute notifications' : 'Mute notifications'}
            </MenuItem>
            {peer ? (
              <>
                <MenuSeparator />
                {conversation.blockedByMe ? (
                  <MenuItem icon={ShieldCheck} onSelect={() => void actions.unblock(peer)}>
                    Unblock {firstName(peer.displayName)}
                  </MenuItem>
                ) : (
                  <MenuItem icon={Ban} danger onSelect={() => void actions.block(peer)}>
                    Block {firstName(peer.displayName)}
                  </MenuItem>
                )}
                {incoming ? null : (
                  <MenuItem icon={Trash2} danger onSelect={() => void actions.hide(conversation)}>
                    Remove chat
                  </MenuItem>
                )}
              </>
            ) : null}
          </Menu>
        </header>

        <div data-chat-wall className="relative isolate flex min-h-0 flex-1 flex-col">
          <ChatWallpaper spec={spec} />
          {mediaEnabled && !request ? (
            <DeviceNotices people={conversation.members.filter((m) => m.id !== viewer.id)} />
          ) : null}
          {error && !data ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
              <p className="font-semibold">Couldn’t load messages</p>
              <p className="text-sm text-muted-foreground">
                Check your connection, then try again.
              </p>
              <Button
                variant="secondary"
                onClick={() => void client.refetchQueries({ include: ['Messages'] })}
              >
                Try again
              </Button>
            </div>
          ) : (loading && !data) || !opened ? (
            <MessagesSkeleton />
          ) : (
            <OpenMediaContext.Provider
              value={viewerIndex >= 0 ? (viewerEntries[viewerIndex]?.item.key ?? null) : null}
            >
              <MessageList
                messages={display}
                viewerId={viewer.id}
                conversationId={id}
                memberName={(userId) =>
                  conversation.members.find((m) => m.id === userId)?.displayName
                }
                onOpenMedia={openMedia}
                isGroup={isGroup}
                hasMore={hasMore}
                loadingMore={loadingMore}
                onLoadMore={loadMore}
                onRetry={retry}
                onDiscard={discard}
                typing={typers}
                firstUnreadId={firstUnread.current ?? undefined}
                intro={intro}
                empty={empty}
                canAct={conversation.canMessage}
                members={conversation.members}
                onReply={startReply}
                onReact={react}
                onJump={(messageId) => void jumpTo(messageId)}
                jump={jump}
                memberStyle={memberStyle}
                notice={notice}
              />
            </OpenMediaContext.Provider>
          )}

          {writingRequest ? (
            <>
              <RequestHint conversation={conversation} />
              <Composer
                key={`${id}:request`}
                draftKey={id}
                autoFocus
                textOnly
                onSend={(body) => send(body)}
                viewerId={viewer.id}
                placeholder={`Send ${firstName(conversation.title)} a message request`}
                onWallpaper={!spec.classic}
              />
            </>
          ) : incoming ? (
            <IncomingRequestBar conversation={conversation} />
          ) : request ? (
            <SentRequestBar conversation={conversation} />
          ) : conversation.canMessage ? (
            <Composer
              key={id}
              draftKey={id}
              autoFocus
              onSend={sendFromComposer}
              replyTo={replyTo}
              conversationId={id}
              viewerId={viewer.id}
              onCancelReply={() => setReply(id, null)}
              onTyping={typingPing}
              placeholder={`Message ${isGroup ? conversation.title : firstName(conversation.title)}`}
              onWallpaper={!spec.classic}
            />
          ) : (
            // A block (either way) ends the conversation; whoever blocked can undo it right here.
            <motion.div
              className="chat-column shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1.5 md:pb-4"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={spring.soft}
            >
              <div
                role="status"
                className="flex min-h-13 items-center justify-center gap-3 rounded-[1.5rem] bg-muted/70 px-4 py-2 text-center text-sm text-muted-foreground"
              >
                {conversation.blockedByMe && peer ? (
                  <>
                    <span>You blocked {firstName(peer.displayName)}.</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void actions.unblock(peer)}
                    >
                      Unblock
                    </Button>
                  </>
                ) : (
                  <span>You can’t reply to this conversation.</span>
                )}
              </div>
            </motion.div>
          )}
        </div>

        {isGroup ? (
          <GroupInfoDialog
            conversation={conversation}
            open={infoOpen}
            onOpenChange={setInfoOpen}
            onOpenTheme={() => {
              setInfoOpen(false);
              setThemeOpen(true);
            }}
          />
        ) : null}

        {themeMounted ? (
          <Suspense fallback={null}>
            <ThemeSheet
              conversation={conversation}
              open={themeOpen}
              onOpenChange={(open) => {
                setThemeOpen(open);
                if (!open) setTrying(null);
              }}
              onTry={setTrying}
            />
          </Suspense>
        ) : null}

        <AnimatePresence>
          {drop.dragging && mediaEnabled && !request ? (
            <DropOverlay
              key="drop"
              name={isGroup ? conversation.title : firstName(conversation.title)}
            />
          ) : null}
        </AnimatePresence>

        {Viewer && viewerIndex >= 0 && viewerEntries[viewerIndex] ? (
          <Viewer
            entries={viewerEntries}
            index={viewerIndex}
            conversationId={id}
            onIndexChange={stepViewer}
            onClose={() => setLightbox(null)}
          />
        ) : null}
      </motion.section>
    </ChatThemeProvider>
  );
}
