// Demo data for local development and README screenshots.
// Safe to run repeatedly: it does nothing if any user already exists.
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { argon2Hash, resealPasswordHashes } from '../src/auth.js';
import { interestKeysOf } from '../src/services/cards.js';
import { seedCrowd as addCrowd } from './crowd.js';
import { AVATAR_COLORS } from '../src/services/users.js';

const prisma = new PrismaClient();
/**
 * The demo users' password. Never a fixed one in the repo (it's public): set SEED_PASSWORD to choose
 * it, or a random one is made and printed once below.
 */
const PASSWORD_FROM_ENV = Boolean(process.env.SEED_PASSWORD);
const PASSWORD = process.env.SEED_PASSWORD || randomBytes(12).toString('base64url');

/** An avatar recipe in the shape the web client draws (AVATAR_PLAN.md §2); unset slots use the defaults. */
const look = (slots: Record<string, string>) =>
  JSON.stringify({ v: 1, style: 'character', ...slots });

// Alice keeps the default character, so the demo shows what everyone starts with.
const people = [
  { username: 'alice', displayName: 'Alice Moreno', avatar: null },
  {
    username: 'bob',
    displayName: 'Bob Carter',
    avatar: look({
      skin: 'bronze',
      hair: 'curly',
      hairColor: 'dark-brown',
      eyes: 'happy',
      mouth: 'grin',
      hat: 'beanie',
      hatColor: 'orange',
      top: 'hoodie',
      topColor: 'grey',
      pet: 'puppy',
    }),
  },
  {
    username: 'carol',
    displayName: 'Carol Nakamura',
    avatar: look({
      skin: 'sand',
      hair: 'bob',
      hairColor: 'black',
      eyes: 'sparkle',
      eyeColor: 'brown',
      glasses: 'round',
      cheeks: 'both',
      earrings: 'pearls',
      top: 'cardigan',
      topColor: 'lilac',
    }),
  },
  {
    username: 'dave',
    displayName: 'Dave Okafor',
    avatar: look({
      skin: 'espresso',
      hair: 'afro',
      hairColor: 'black',
      brows: 'thick',
      mouth: 'teeth',
      glasses: 'shades',
      glassesColor: 'gold',
      top: 'jersey',
      topColor: 'teal',
      neck: 'chain',
    }),
  },
  {
    username: 'erin',
    displayName: 'Erin Walsh',
    avatar: look({
      skin: 'ivory',
      hair: 'space-buns',
      hairColor: 'ginger',
      cheeks: 'freckles',
      mark: 'star',
      mouth: 'cat',
      hat: 'clips',
      hatColor: 'yellow',
      top: 'overalls',
      topColor: 'denim',
      pet: 'frog',
    }),
  },
];

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

/** Card recipes in the shape the web client draws (CARDS_PLAN.md §2); unset keys use the defaults. */
const card = (o: Record<string, unknown>) => JSON.stringify({ v: 1, ...o });

// Alice keeps the default card; Bob's and Carol's links are public.
const cards: Record<string, { card: string; cardShared: boolean }> = {
  bob: {
    cardShared: true,
    card: card({
      about: 'Weekend hiker, weekday coffee snob.\nAsk me about trail maps.',
      interests: ['hiking', 'camping', 'coffee', { t: 'Trail maps', e: '🗺️' }],
      bg: 'mint-fizz',
      pattern: 'waves',
      layout: 'banner',
      accent: 'teal',
      border: 'thick',
      borderColor: 'ink',
      corners: 'round',
      chips: 'pill',
      button: 'solid',
      divider: 'wavy',
      font: 'bubbly',
      stickers: [
        { k: 'sun', x: 0.88, y: 0.06, s: 0.9, r: 10 },
        { e: '🥾', x: 0.1, y: 0.47, s: 0.6, r: -14 },
      ],
    }),
  },
  carol: {
    cardShared: true,
    card: card({
      about:
        'Product designer. I collect fonts and houseplants.\nHappy to give feedback on anything!',
      interests: ['design', 'drawing', 'gardening', 'museums', 'tea'],
      bg: 'candy',
      layout: 'centered',
      name: 'both',
      accent: 'rose',
      border: 'stitched',
      borderColor: 'accent',
      frame: 'blob',
      ring: 'thick',
      chips: 'sticker',
      button: 'pill',
      divider: 'dotted',
      font: 'storybook',
      finish: 'gloss',
      stickers: [
        { k: 'flower', c: 'rose', x: 0.86, y: 0.08, s: 0.9, r: 12 },
        { k: 'sparkle', c: 'yellow', x: 0.13, y: 0.3, s: 0.6, r: 0 },
        { k: 'tape', c: 'lilac', x: 0.5, y: 0.01, s: 1.1, r: 0 },
      ],
    }),
  },
  dave: {
    cardShared: false,
    card: card({
      about: 'Backend person. Night owl.\nWill debug for snacks.',
      interests: ['coding', 'games', 'ramen', { t: 'Mechanical keebs', e: '⌨️' }],
      bg: 'galaxy',
      pattern: 'stars',
      patternTone: 'white',
      layout: 'side',
      accent: 'lilac',
      border: 'foil',
      finish: 'holo',
      frame: 'hexagon',
      ring: 'rainbow',
      chips: 'outline',
      button: 'outline',
      divider: 'stars',
      font: 'pixel',
      stickers: [{ k: 'controller', c: 'lilac', x: 0.86, y: 0.52, s: 0.8, r: -12 }],
    }),
  },
  erin: {
    cardShared: false,
    card: card({
      about: 'Bakes too much. Shares everything.',
      interests: ['baking', 'cats', 'reading', 'yoga'],
      bg: 'lemon',
      pattern: 'dots',
      accent: 'orange',
      border: 'ticket',
      chips: 'tag',
      button: 'soft',
      divider: 'dashed',
      font: 'handwritten',
      frame: 'stamp',
      stickers: [
        { k: 'donut', c: 'rose', x: 0.85, y: 0.08, s: 0.9, r: 14 },
        { k: 'cat', x: 0.12, y: 0.62, s: 0.7, r: -10 },
      ],
    }),
  },
};

async function main() {
  if ((await prisma.user.count()) > 0) {
    console.log('Seed skipped: database already has users.');
    await seedCrowd();
    await resealPasswordHashes();
    return;
  }
  // argon2id once for everyone; each account's copy is sealed with the pepper at the end.
  const passwordHash = await argon2Hash(PASSWORD);
  const users: Record<string, string> = {};
  for (const [i, p] of people.entries()) {
    const u = await prisma.user.create({
      data: {
        ...p,
        email: `${p.username}@example.com`,
        passwordHash,
        avatarColor: AVATAR_COLORS[(i * 3) % AVATAR_COLORS.length]!,
        ...cards[p.username],
        // What the card deck matches on (services/cards.ts writes it on every save).
        interestKeys: interestKeysOf(cards[p.username]?.card ?? null),
        // Demo accounts have "been around": the welcome is for new sign-ups.
        welcomedAt: new Date(),
      },
    });
    users[p.username] = u.id;
  }
  const id = (name: string) => users[name]!;

  // Messages are sealed and signed in browsers (CRYPTO.md §3): a seed holds no keys and can't make a
  // real one. So each person gets a stand-in device and, per chat, a stand-in key, and every demo
  // line is stored as random bytes of a valid shape. The chats, order, unread counts, replies and
  // reactions are all real; the text isn't there to read (the lines below only say who spoke when).
  const devices: Record<string, string> = {};
  for (const [username, userId] of Object.entries(users)) {
    const device = await prisma.device.create({
      data: {
        userId,
        publicKey: randomBytes(2592),
        kemPublicKey: randomBytes(1665),
        kemSignature: randomBytes(4627),
      },
    });
    devices[username] = device.id;
  }
  const sealedLike = (steps = 1) => randomBytes(28 + 256 * steps);

  /** A reply (index of the quoted line in the same chat) and reactions: person → [emoji, minutes ago]. */
  interface Extra {
    replyTo?: number;
    reactions?: Record<string, [string, number]>;
  }

  async function chat(
    data: {
      type: 'DIRECT' | 'GROUP';
      name?: string;
      members: string[];
      readUpTo?: Record<string, number>;
      /** A chat theme preset, who set it and how many minutes ago. */
      theme?: { preset: string; by: string; ago: number };
      /** Group members' own colours. */
      colors?: Record<string, string>;
    },
    lines: Array<[string, string, number, Extra?]>, // [sender, text, minutes ago, extras]
  ) {
    const memberIds = data.members.map(id);
    const last = lines.at(-1)?.[2] ?? 0;
    const conv = await prisma.conversation.create({
      data: {
        type: data.type,
        name: data.name,
        directKey: data.type === 'DIRECT' ? [...memberIds].sort().join(':') : null,
        createdById: memberIds[0]!,
        createdAt: minutesAgo(60 * 24 * 3),
        lastMessageAt: minutesAgo(last),
        ...(data.theme
          ? {
              theme: JSON.stringify({ v: 1, preset: data.theme.preset }),
              themeSetById: id(data.theme.by),
              themeSetAt: minutesAgo(data.theme.ago),
            }
          : {}),
        members: {
          create: memberIds.map((userId, i) => ({
            userId,
            role: i === 0 ? 'OWNER' : 'MEMBER',
            // Members are "read up to" N minutes ago; default: everything is read.
            lastReadAt: minutesAgo(data.readUpTo?.[data.members[i]!] ?? 0),
            color: data.colors?.[data.members[i]!] ?? null,
          })),
        },
      },
    });
    const ids: string[] = [];
    const epochs: Record<string, string> = {};
    // One stand-in key per speaker (or reactor) per chat, ready, sealed to their own device only.
    const epochOf = async (who: string) =>
      (epochs[who] ??= (
        await prisma.keyEpoch.create({
          data: {
            conversationId: conv.id,
            userId: id(who),
            number: 1,
            creatorDeviceId: devices[who]!,
            announcement: randomBytes(300),
            signature: randomBytes(4627),
            recipientDeviceIds: [devices[who]!],
            readyAt: new Date(),
            envelopes: { create: { deviceId: devices[who]!, envelope: randomBytes(1725) } },
          },
        })
      ).id);
    for (const [sender, , ago, extra] of lines) {
      const replyToId = extra?.replyTo === undefined ? null : ids[extra.replyTo]!;
      const epochId = await epochOf(sender);
      const message = await prisma.message.create({
        data: {
          conversationId: conv.id,
          senderId: id(sender),
          senderDeviceId: devices[sender]!,
          epochId,
          sealedBody: sealedLike(),
          signature: randomBytes(4627),
          createdAt: minutesAgo(ago),
          replyToId,
        },
      });
      ids.push(message.id);
      // Reactions are sealed too (step 8): the emoji below says what the demo means, not what's stored.
      for (const [who, [, reactedAgo]] of Object.entries(extra?.reactions ?? {})) {
        await prisma.reaction.create({
          data: {
            messageId: message.id,
            userId: id(who),
            deviceId: devices[who]!,
            epochId: await epochOf(who),
            reactionId: `r_${randomBytes(16).toString('base64url')}`,
            sealedEmoji: sealedLike(),
            signature: randomBytes(4627),
            createdAt: minutesAgo(reactedAgo),
            updatedAt: minutesAgo(reactedAgo),
          },
        });
      }
    }
  }

  const day = 60 * 24;
  await chat(
    {
      type: 'DIRECT',
      members: ['alice', 'bob'],
      readUpTo: { alice: 0 },
      theme: { preset: 'doodles', by: 'bob', ago: 20 },
    },
    [
      ['bob', 'Morning! Did you get a chance to look at the new designs?', day + 190],
      ['alice', 'Yes — I like the simpler sidebar a lot.', day + 185],
      ['bob', 'Great. Shipping the mobile layout today.', day + 180],
      ['alice', 'Hey Bob, how is the mobile layout going?', 42],
      ['bob', 'Pretty well! Messages now arrive instantly instead of polling.', 38],
      ['alice', 'Nice. Does it work when the phone is offline for a bit?', 35],
      [
        'bob',
        'It reconnects on its own and shows a little banner while it does.',
        33,
        { replyTo: 5, reactions: { alice: ['🙌', 30] } },
      ],
      ['bob', 'Want to try it on your phone?', 32],
      // Bob's reaction comes after the last message, so the chat list mentions it.
      ['alice', 'Absolutely, send me the link 🚀', 6, { reactions: { bob: ['❤️', 4] } }],
    ],
  );

  await chat(
    {
      type: 'GROUP',
      name: 'Weekend hike 🥾',
      members: ['alice', 'bob', 'carol', 'dave'],
      readUpTo: { alice: 25 },
      theme: { preset: 'matcha', by: 'carol', ago: 60 },
      colors: { bob: 'orange' },
    },
    [
      ['carol', 'Forecast looks clear for Saturday!', 190],
      ['dave', 'I can drive. Leaving at 7:30?', 120, { reactions: { carol: ['🙏', 110] } }],
      ['bob', '7:30 works for me', 90, { replyTo: 1 }],
      [
        'carol',
        'Bringing sandwiches for everyone',
        28,
        { reactions: { alice: ['❤️', 26], bob: ['😂', 25], dave: ['❤️', 24] } },
      ],
      ['dave', 'Legend. I’ll grab the coffee.', 22],
      ['bob', 'Trail map is in the shared folder', 18],
    ],
  );

  await chat({ type: 'DIRECT', members: ['alice', 'carol'], readUpTo: { alice: 0 } }, [
    ['alice', 'Thanks for reviewing the PR!', day * 2 + 30],
    ['carol', 'Anytime. Left two small comments.', day * 2 + 20],
  ]);

  await chat(
    {
      type: 'GROUP',
      name: 'Design crit',
      members: ['erin', 'alice', 'carol'],
      readUpTo: { alice: 0 },
    },
    [
      ['erin', 'Posted the latest mockups in the doc.', day + 400],
      ['carol', 'Love the calmer palette.', day + 380, { reactions: { alice: ['💯', day + 370] } }],
    ],
  );

  const names = people.map((p) => p.username).join(', ');
  console.log(
    PASSWORD_FROM_ENV
      ? `Seeded ${people.length} users (${names}); their password is SEED_PASSWORD.`
      : `Seeded ${people.length} users (${names}) with a random password, shown only now: ${PASSWORD}\n` +
          'Set SEED_PASSWORD (in .env) to choose it instead.',
  );
  await seedCrowd();
  // The second layer: every bare argon2id hash is encrypted under PASSWORD_PEPPER, per account.
  await resealPasswordHashes();
}

/** SEED_CROWD=<n> adds n more people with all sorts of cards, for the Discover deck (see crowd.ts). */
async function seedCrowd() {
  const count = Math.min(300, Math.max(0, Number(process.env.SEED_CROWD) || 0));
  if (count === 0) return;
  const added = await addCrowd(prisma, count, await argon2Hash(PASSWORD));
  console.log(`Crowd: added ${added} of ${count} people with cards (the rest were already there).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
