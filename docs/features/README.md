<sub>[← jessDek](../../README.md)</sub>

# Features

Everything jessDek does. To run your own, see [Self-hosting](../self-hosting/README.md).

- [Chats](#chats)
- [Discover: the card deck](#discover-the-card-deck)
- [Roulette](#roulette)
- [Message requests and group invites](#message-requests-and-group-invites)
- [Photos and videos](#photos-and-videos)
- [Devices you trust](#devices-you-trust)
- [Avatars](#avatars)
- [Cards](#cards)
- [Chat themes](#chat-themes)

## Chats

<div align="center">

<img src="../screenshots/chat-desktop-light.png" alt="A group chat on desktop with the Matcha theme, member colours, a reply, reactions and someone typing, and a message request waiting above the chat list" width="800">

</div>

- **Instant delivery.** Messages, typing indicators, unread counts and online status arrive live over WebSockets, with no polling.
- **Direct messages and group chats.** Find people by username with live search. A new chat starts as a [message request](#message-requests-and-group-invites), and groups invite people instead of adding them. Rename or leave groups at any time.
- **Replies and reactions.** Reply to any message and it arrives with a quote of the original; tap the quote to jump back to it. React with one emoji per person: six quick ones, or any emoji from a searchable picker. On phones, long-press a message for reactions and swipe it right to reply; on desktop, hover it or right-click. Reactions are quiet: no sound, and they never count as unread.
- **You decide who reaches you.** Block someone and they can't message you, start a chat with you or add you to groups, and neither of you sees the other's online status. Mute any chat, remove a direct chat from your list, and (as a group's owner) remove members.
- **Pleasant to use.** Messages appear immediately and retry if sending fails. Unread badges (and a count in the tab title), a "new messages" pill, infinite scroll through history, day separators and a reconnecting banner. A soft chime plays when something happens in a chat you're not looking at, with a gentler one for groups; preview the sounds or turn them off in **Settings → Sounds**. New accounts get a one-time welcome that points them to their avatar and card.
- **Keyboard friendly.** `Ctrl/⌘ + K` starts a new chat, `/` searches your chats, `Alt + ↑/↓` switches between them and `Esc` closes one. Start typing anywhere in a chat and it lands in the message box. In the message list, the arrow keys walk the messages, `Enter` opens one's actions and `R` replies to it.
- **Mobile-first.** A single pane on phones (swipe in from the left edge to go back) and two panes on desktop. Respects safe areas, uses 44 px tap targets, and can be installed as a PWA. It follows your device's light or dark setting, or you can pick one in **Settings → Appearance**.
- **Smooth.** Soft spring animations that run on the compositor wherever they can, so dialogs, menus and the Discover deck stay fluid on modest hardware. If your device asks for reduced motion, jessDek uses less of it.

## Discover: the card deck

The **compass** next to New chat opens **Discover**: a deck of cards from everyone who shares **at least one interest** with you (built-in interests by id, your own words without regard to case). People you blocked, or who blocked you, never appear.

<div align="center">

<img src="../screenshots/discover-deck-dark.png" alt="The Discover deck on desktop in dark mode: a fan of five cards, each in a different style" width="800">

<img src="../screenshots/discover-say-hi-phone-light.png" alt="One card opened from the deck on a phone, with suggested openers about a shared interest" width="300">

</div>

- **The front page** shows a stack. The card on top is where the deck starts, picked at random each time a deck is dealt. Tap it, or **Open the deck**.
- **The deck** is a fan of five cards, the middle one largest. Swipe or drag it, use **← →**, the arrow buttons, or tap a side card to bring it to the middle. It's a circle in a fixed order, so going round brings you back. Decks of fewer than five cards don't loop: they stop at the ends. **Shuffle** deals again from someone else.
- **Tap the middle card** to open it, with a box to say hi. Above the box are **suggested openers** written from the interests you share. Pick one (it fills the box, and you can change it) and send it. It goes out as an ordinary [message request](#message-requests-and-group-invites). If you already have a chat or a request with that person, the box says so instead. **Back to deck** returns to the same card without loading anything again.
- **Full quality or Light.** Every card is drawn in full by default: stickers, patterns, finishes and shadows. **Light** draws simpler cards (the same colours, avatar and text) with snappier motion, which is much easier on older phones and laptops. Switch it with the feather button in the deck's header or in **Settings → Discover**. It's kept per device, and a card you open is always shown in full.

Cards load lazily from both ends of the deck: five each side to start, then five more whenever a side runs low, with at most ten kept each side. Decks of up to 21 people arrive in one go. Someone who blocks you while their card is already loaded drops out of the deck when you open it. The rules are in [CARD_LOADING.md](../planning/CARD_LOADING.md) and [DECK_QUALITY_PLAN.md](../planning/DECK_QUALITY_PLAN.md).

## Roulette

The **dice** next to the compass open **Roulette**: a live chat with whoever else is waiting at that moment. It works without an account too, from **Try Roulette** on the sign-in page. It is only there if whoever runs the server [turned it on](../self-hosting/README.md#roulette).

- **Start.** Tick that you're 18 or over and press Start. The next person to wait is matched with you at once, and a chime plays. If it's quiet, it says so, with the real number of people there. Keep the tab in view: one in the background for a minute stops waiting.
- **A stranger, and only that.** You both get a new random name, such as "Sunny Otter", for every chat. They see your avatar, never your username or card. Guests get a random avatar and can roll another.
- **Text and games only.** Messages of up to 500 characters. No photos or videos, and links aren't clickable.
- **Next** ends the chat and finds someone else, and `Esc` twice leaves. The two of you aren't matched again for five minutes. If they leave, you can still read the chat until you move on.
- **Nothing is kept.** The chat is [encrypted between the two browsers](../security/README.md#roulette) and gone when you move on. There is no way to stay in touch afterwards.
- **Report** is in the header, and stays for ten minutes after a chat ends. You choose a reason and whether to send your copy of the last messages. Reporting ends the chat, and the other person only sees that you left. People you blocked, or who blocked you, are never matched with you.

**Play** (the gamepad in the message box) invites them to a game, on a board above the chat:

- **This or that.** Ten quick questions, both answered in secret. See how many you share.
- **Rock paper scissors.** Pick in secret, first to three.
- **Four in a row.** Take turns dropping pieces on a 7 by 6 board.

Neither side can peek at a secret pick or change one: each browser commits to its pick before either is shown, and checks every move the other makes.

## Message requests and group invites

Nobody lands in your chats uninvited. A chat with someone new starts as a **request**, and a group only gets people who say yes.

<div align="center">

<img src="../screenshots/request-phone-light.png" alt="A message request on a phone: the one message, with Block, Decline and Accept where the composer would be" width="300">

</div>

- **A new direct chat is a request.** Whoever starts it can send **one message, text only**: no photos, videos, replies or reactions. Then their composer is replaced by "Request sent · Erin can accept or decline". Chats you already had are unchanged, and once it is accepted a chat is an ordinary one.
- **You see it under Requests.** A **Requests** row above your chats counts what is waiting (message requests and group invites together) and opens a list. Opening a request shows the message with **Accept**, **Decline** and **Block** where the composer would be. Looking at it tells the sender nothing.
- **The sender finds out.** Accepting turns the request into an ordinary chat for both people, and the sender gets a toast ("Erin accepted your message request") while their composer switches over live. After a decline their chat says so and they can't send another. **A decline is final**: it only opens up again if the person who declined starts a chat themselves. Blocking from a request declines it, and the sender sees the same thing as for any decline.
- **Groups invite instead of adding.** Creating a group, or inviting people later, sends invites. An invite shows the group's name, who invited you and who is in it, but none of its messages, with **Join group** and **Decline**. The inviter gets a toast with the answer, and **Group info** lists who is still invited and who declined. The person who sent an invite, or the group's owner, can take it back while it is pending. A declined invite is final for that group.
- **Quiet and private.** Requests and invites make no sound and don't count in the tab title. Until a request is accepted, the two people see nothing of each other: no online status, typing or profile changes. Someone can reach out to at most 20 new people an hour, counting requests and invites together.

## Photos and videos

<div align="center">

<img src="../screenshots/chat-phone-dark.png" alt="A direct chat on a phone in dark mode with the Doodles theme, and a bowl of ramen, a puppy, a vintage car and a corgi video just sent" width="300">

</div>

- **Device to device.** Photos and videos go straight between browsers over WebRTC and are never stored on the server, up to 10 per message with a caption.
- **Encrypted between the two browsers** with a post-quantum key exchange that both devices sign, so not even the server can read them. See [Security and privacy](../security/README.md).
- **Available while someone has them.** A file can be downloaded while someone who has it is online. The app says so ("Waiting for Alice to come online") and fills in by itself when they return.
- **Your choice of downloads.** In **Settings → Photos & videos** you choose what downloads by itself (everything, photos only, or nothing), see how much is kept on the device, and can turn on **Hide my IP address** to send media through the server instead.
- **No location data.** Photos are re-encoded before sending, which removes it. Videos are sent as they are.

## Devices you trust

Every browser you sign in on has its own key. When someone you chat with gets a new device, the chat asks you to approve it before messages, photos and videos go to it: compare its code with them first if you like, then approve, put it off, or reject it.

- Codes are on people's cards and in **Group info**.
- **Settings → Your devices** lists your own (when each was added and last seen, which one you're on) and lets you remove any of them. Removing one signs that browser out.
- You get a notice when your own account signs in somewhere new.

## Avatars

Everyone has a cartoon character as their avatar, drawn head and shoulders on their own background colour. It starts as the same default character for everybody, and you dress it up in **Settings → Edit avatar**:

<div align="center">

<img src="../screenshots/avatar-studio-desktop-light.png" alt="The avatar studio on desktop: a live preview with a flower crown and a bunny, beside a grid of headwear" width="800">

</div>

- **Face:** 10 skin tones, 6 face shapes, 16 eyes in 7 colours, brows, noses, 14 mouths, blush and freckles, and cheek stickers.
- **Hair:** 36 styles in 16 colours (long styles tuck behind the ears and fall over the shoulders), and hair clips.
- **Wardrobe:** 26 hats and headwear, 21 tops, 13 neck accessories, glasses, 8 earrings, and 19 colours for hats, tops, neck items, clips and earrings.
- **A little pet** on your shoulder: a cat, puppy, chick, bunny, frog, ghost, hamster or bear.
- **Specials:** nine ready-made characters in a finer, softer style (thin lines, doe eyes and tiny mouths, with beanies, headphones, bead necklaces and more). Pick one, then change anything in the other tabs as usual. The **Fine** line weight works on any look.

The studio has undo (`Ctrl/⌘ + Z`) and a randomize button. Unsaved changes wait on your device until you come back. If you'd rather not have a character, you can show your initials instead.

## Cards

Everyone has a **card**: a portrait card with their `@username`, their avatar, up to six interests and a short "about me", plus a **Message** button. Tap someone in a chat header, a group's member list, a group message or New chat search to see theirs. Your interests are also what [Discover](#discover-the-card-deck) matches on. Design your own in **Settings → Your card**:

<div align="center">

<img src="../screenshots/card-studio-phone-dark.png" alt="The card studio on a phone in dark mode: a peach card with hearts and stickers" width="300">

</div>

- **Words:** an about of up to 150 characters, and interests picked from about 100 built-in ones, or your own with an emoji.
- **Look:** solid and gradient backgrounds, patterns, borders and corners, finishes (gloss, holographic, glitter, paper), four layouts, seven fonts, dividers, interest and button styles, and a frame and ring for your avatar.
- **Stickers:** up to eight, drawn in the avatar style or any emoji. Drag them anywhere, resize and turn them, or pinch on a phone.

Every card is the same size, so long text shrinks to fit. Each card has a link, `/@username`. People on jessDek can always open it; turn on **Share my card** and anyone can, even without an account. Their Message button asks them to sign in or sign up, then opens the chat with you.

## Chat themes

Every chat, direct or group, can have a **theme**: a wallpaper of soft colour with fine-line doodles in the avatar style, an accent for your bubbles, the send button and links, and a bubble style. Open a chat's menu and pick **Theme**. The chat behind the sheet shows each choice live, and closing without saving keeps the old theme. The pictures under [Chats](#chats) and [Photos and videos](#photos-and-videos) show Matcha in a group and Doodles in a direct chat.

- **Shared.** Everyone in the chat sees the same theme, and anyone in it can change it. The chat then shows a quiet line such as "Carol changed the theme to Matcha · Change", and the chat list mentions it too. Like reactions, a theme change makes no sound and doesn't count as unread.
- **17 presets:** Classic (the default look), Doodles, Blush, Matcha, Lemonade, Ocean, Lavender, Peach, Candy, Snacks, Space, Pets, Sunset, Notebook, Arcade, Soda and Mixtape.
- **Custom:** choose from 14 accents and 19 wallpapers (solids and gradients). Add one of 16 doodle patterns, from simple hearts, stars and waves to line-art scatters of snacks, pets, space and music. Then pick a bubble style: **solid**, **soft** (a light wash of the accent) or **outline** (a thin ink outline, like a sticker).
- **Light and dark.** Every theme has a hand-tuned dark version and follows the app's light or dark setting. A contrast test checks the text in every preset and custom combination, in both modes.
- **Member colours in groups.** Each member gets their own colour for their name, a tint on their bubbles, and the bar of a quote of their messages. Colours are assigned from a palette of 10 in join order, and anyone can pick their own for that group in **Group info → Your colour**.

Chats nobody has themed keep the Classic look.
