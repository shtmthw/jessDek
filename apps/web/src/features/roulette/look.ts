import { BACKGROUNDS } from '../avatar/palettes';
import { DEFAULT_RECIPE, randomRecipe, serializeRecipe } from '../avatar/recipe';

/** What this browser remembers for Roulette. Never anything that was said in it. */

const ADULT = 'roulette:adult';
const LOOK = 'roulette:look';

/** They ticked "I'm 18 or over" here before. */
export function saidAdult(): boolean {
  try {
    return localStorage.getItem(ADULT) === 'yes';
  } catch {
    return false;
  }
}

export function setSaidAdult(yes: boolean): void {
  try {
    if (yes) localStorage.setItem(ADULT, 'yes');
    else localStorage.removeItem(ADULT);
  } catch {
    /* private mode: asked again next time */
  }
}

/** A guest's avatar recipe and background colour. A member's come from their account. */
export interface GuestLook {
  avatar: string;
  color: string;
}

/** A new random look, kept for this tab's session. */
export function rollLook(): GuestLook {
  const look = {
    avatar: serializeRecipe(randomRecipe(DEFAULT_RECIPE)),
    color: BACKGROUNDS[Math.floor(Math.random() * BACKGROUNDS.length)]!.color,
  };
  try {
    sessionStorage.setItem(LOOK, JSON.stringify(look));
  } catch {
    /* private mode: a reload rolls another */
  }
  return look;
}

/** The look this tab has been using, or a first one. */
export function guestLook(): GuestLook {
  try {
    const { avatar, color } = JSON.parse(sessionStorage.getItem(LOOK) ?? '') as GuestLook;
    if (typeof avatar === 'string' && /^#[0-9a-f]{6}$/i.test(color)) return { avatar, color };
  } catch {
    /* none yet, or not readable */
  }
  return rollLook();
}
