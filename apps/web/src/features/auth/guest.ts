import { BACKGROUNDS as AVATAR_BACKGROUNDS } from '../avatar/palettes';
import { DEFAULT_RECIPE, randomRecipe, serializeRecipe } from '../avatar/recipe';
import { COLORS, optionIds } from '../card/catalog';
import { INTEREST_GROUPS, interestById } from '../card/interests';
import {
  DEFAULT_CARD,
  fitAbout,
  INTERESTS_MAX,
  randomStyle,
  serializeCard,
  type CardRecipe,
  type Sticker,
} from '../card/recipe';
import { STICKER_IDS } from '../card/stickerIds';
import { USERNAME_RE } from './validation';

/**
 * "Continue as guest": a whole account made up on the spot. Name, avatar and card are random, and
 * the card is filled in (words, interests, stickers), never the empty default. It is an ordinary
 * account under the same sign-up rules and limits; only its password is random and never shown.
 */

// At most 7 letters each, so `adj_animal` plus 4 digits fits the 20-character username limit.
const ADJECTIVES = [
  'sunny',
  'brave',
  'cosmic',
  'fuzzy',
  'gentle',
  'jolly',
  'lucky',
  'mellow',
  'nimble',
  'quiet',
  'rapid',
  'silly',
  'snowy',
  'witty',
  'zesty',
  'breezy',
  'dreamy',
  'golden',
  'happy',
  'misty',
  'plucky',
  'rustic',
  'sleepy',
  'spicy',
  'swift',
  'tiny',
  'velvet',
  'wild',
  'cozy',
  'bold',
] as const;
const ANIMALS = [
  'otter',
  'panda',
  'fox',
  'koala',
  'lynx',
  'heron',
  'badger',
  'moose',
  'gecko',
  'raven',
  'walrus',
  'falcon',
  'beaver',
  'kitten',
  'puffin',
  'lemur',
  'bison',
  'yak',
  'newt',
  'owl',
  'tiger',
  'whale',
  'crane',
  'hare',
  'mole',
  'seal',
  'wombat',
  'robin',
  'llama',
  'squid',
] as const;

const OPENERS = [
  'Just passing through 👋',
  'Here for good chats and bad puns.',
  'Guest star, no script.',
  'New here and saying yes to everything.',
  'Professional snack enthusiast.',
  'Probably overthinking this bio.',
  'Collector of tiny joys.',
  'Powered by curiosity and tea.',
] as const;
const CLOSERS = ['Say hi!', 'Ask me anything.', 'Tell me your favourite song.', 'Let’s talk.'];

/** Where stickers sit: top corners and the sides, clear of the words and the Message button. */
const STICKER_SPOTS = [
  { x: 0.12, y: 0.08 },
  { x: 0.88, y: 0.08 },
  { x: 0.08, y: 0.42 },
  { x: 0.92, y: 0.42 },
] as const;
const STICKER_EMOJI = ['✨', '🌈', '🎈', '🍀', '🌻', '🎧', '🍕', '🚀', '🐾', '🌙'] as const;

export interface Guest {
  username: string;
  displayName: string;
  email: string;
  password: string;
  avatar: string;
  avatarColor: string;
  card: string;
}

const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** Uniform in [0, 1), from the browser's cryptographic generator. */
export function cryptoRandom(): number {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return n! / 2 ** 32;
}

/** A password nobody chose and nobody sees: 32 bytes, base64url. */
function randomPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Picks `n` different items. */
function sample<T>(list: readonly T[], n: number, rand: () => number): T[] {
  const pool = [...list];
  const out: T[] = [];
  while (out.length < n && pool.length > 0)
    out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]!);
  return out;
}

export function randomCard(rand: () => number = cryptoRandom): CardRecipe {
  const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
  const allInterests = INTEREST_GROUPS.flatMap((g) => g.items.map((it) => it.id));
  const interests = sample(allInterests, 3 + Math.floor(rand() * (INTERESTS_MAX - 2)), rand);
  const [a, b] = interests.map((id) => interestById(id)!.label.toLowerCase());
  const about = fitAbout(`${pick(OPENERS)}\nInto ${a} and ${b}. ${pick(CLOSERS)}`);

  const colorIds = COLORS.map((c) => c.id).filter((id) => id !== 'white');
  const stickers: Sticker[] = sample(STICKER_SPOTS, 2 + Math.floor(rand() * 3), rand).map(
    (spot) => {
      const place = {
        x: spot.x,
        y: spot.y,
        s: 0.6 + rand() * 0.4,
        r: Math.round(rand() * 50 - 25),
      };
      return rand() < 0.65
        ? { k: pick(STICKER_IDS), c: pick(colorIds), ...place }
        : { e: pick(STICKER_EMOJI), ...place };
    },
  );

  const styled = randomStyle({ ...DEFAULT_CARD, about, interests, stickers }, rand);
  return { ...styled, name: pick(optionIds('name')) };
}

export function randomGuest(rand: () => number = cryptoRandom): Guest {
  const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
  const adjective = pick(ADJECTIVES);
  const animal = pick(ANIMALS);
  const digits = String(Math.floor(rand() * 10_000)).padStart(4, '0');
  const username = `${adjective}_${animal}${digits}`;
  if (!USERNAME_RE.test(username)) throw new Error(`bad guest username: ${username}`);
  return {
    username,
    displayName: `${capital(adjective)} ${capital(animal)}`,
    // .invalid is reserved (RFC 2606): it can never be someone's real address.
    email: `${username}@guest.invalid`,
    password: randomPassword(),
    avatar: serializeRecipe(randomRecipe(DEFAULT_RECIPE, rand)),
    avatarColor: pick(AVATAR_BACKGROUNDS).color,
    card: serializeCard(randomCard(rand)),
  };
}
