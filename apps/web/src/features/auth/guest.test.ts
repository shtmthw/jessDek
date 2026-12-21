import { describe, expect, it } from 'vitest';
import { parseRecipe, serializeRecipe } from '../avatar/recipe';
import { BACKGROUNDS } from '../avatar/palettes';
import { DEFAULT_CARD, parseCard, sameCard, serializeCard } from '../card/recipe';
import { randomCard, randomGuest } from './guest';
import { USERNAME_RE, validateSignUp } from './validation';

describe('randomGuest', () => {
  it('makes accounts that pass the sign-up rules', () => {
    for (let i = 0; i < 200; i += 1) {
      const g = randomGuest();
      expect(g.username).toMatch(USERNAME_RE);
      expect(validateSignUp(g)).toEqual({});
      expect(g.email.endsWith('@guest.invalid')).toBe(true);
      expect(g.displayName.length).toBeGreaterThan(0);
      expect(g.displayName.length).toBeLessThanOrEqual(40);
      expect(g.password.length).toBeGreaterThanOrEqual(40);
      expect(BACKGROUNDS.map((b) => b.color)).toContain(g.avatarColor);
    }
  });

  it('gives a different name and password each time', () => {
    const a = randomGuest();
    const b = randomGuest();
    expect(a.password).not.toBe(b.password);
    const names = new Set(Array.from({ length: 50 }, () => randomGuest().username));
    expect(names.size).toBeGreaterThan(45);
  });

  it('saves an avatar and a card that survive a round trip unchanged', () => {
    for (let i = 0; i < 100; i += 1) {
      const g = randomGuest();
      expect(serializeRecipe(parseRecipe(g.avatar))).toBe(g.avatar);
      expect(serializeCard(parseCard(g.card))).toBe(g.card);
      expect(g.card.length).toBeLessThanOrEqual(4096);
      expect(g.avatar.length).toBeLessThanOrEqual(1024);
    }
  });
});

describe('randomCard', () => {
  it('is never the empty default card', () => {
    for (let i = 0; i < 100; i += 1) {
      const card = randomCard();
      expect(sameCard(card, DEFAULT_CARD)).toBe(false);
      expect(card.about.trim().length).toBeGreaterThan(0);
      expect(card.interests.length).toBeGreaterThanOrEqual(3);
      expect(card.stickers.length).toBeGreaterThanOrEqual(2);
    }
  });
});
