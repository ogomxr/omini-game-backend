// Game rules shared by the phones and the game server (ogomxr/omini-game-backend), which deals the cards.

import { CATEGORIES, type Pair, type Word } from "./words";

// 0 Classic, 2 Undercover. 1 was "With hint", which is gone: games asked for with it (by pages from
// before, or settings saved then) are Classic. The numbers stay, because old pages send them.
export type Mode = 0 | 2;
export const MODES: readonly Mode[] = [0, 2];

// What one player sees on their card. In Undercover the impostor gets a normal-looking card with the other word.
// Cards no longer say who goes first: anyone can start. Pages from before read the missing `first` as no.
export type Card = { impostor: false; word: Word } | { impostor: true };

// 0 = Mixed (all categories), 1..n = CATEGORIES[i - 1]
export const CATEGORY_COUNT = CATEGORIES.length + 1;
export const MIN_PLAYERS = 3;

export const maxImpostors = (players: number) => Math.max(1, Math.min(3, Math.floor((players - 1) / 2)));

export function shuffle<T>(arr: T[], r: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function pairPool(category: number): readonly Pair[] {
  return category === 0 ? CATEGORIES.flatMap((c) => c.pairs) : CATEGORIES[category - 1].pairs;
}

export function makeCard(mode: Mode, word: Word, alt: Word, impostor: boolean): Card {
  if (!impostor) return { impostor: false, word };
  if (mode === 2) return { impostor: false, word: alt };
  return { impostor: true };
}
