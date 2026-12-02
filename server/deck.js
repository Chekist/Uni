import { randomInt } from './random.js';

export const COLORS = ['red', 'yellow', 'green', 'blue'];
export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 10;
export const TARGET_SCORE = 500;

export function createDeck() {
  const deck = [];
  let serial = 0;
  const add = (color, type, value = null, copies = 1) => {
    for (let copy = 0; copy < copies; copy += 1) {
      deck.push({ id: `card-${serial++}`, color, type, value });
    }
  };

  for (const color of COLORS) {
    add(color, 'number', 0);
    for (let value = 1; value <= 9; value += 1) add(color, 'number', value, 2);
    add(color, 'skip', null, 2);
    add(color, 'reverse', null, 2);
    add(color, 'draw2', null, 2);
  }
  add(null, 'wild', null, 4);
  add(null, 'wild4', null, 4);
  return deck;
}

export function shuffle(cards) {
  for (let index = cards.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [cards[index], cards[other]] = [cards[other], cards[index]];
  }
  return cards;
}

export function cardPoints(card) {
  if (card.type === 'number') return card.value;
  if (card.type === 'wild' || card.type === 'wild4') return 50;
  return 20;
}

export function canPlay(card, topCard, currentColor) {
  if (!card || !topCard || !currentColor) return false;
  if (card.type === 'wild' || card.type === 'wild4') return true;
  if (card.color === currentColor) return true;
  if (card.type === 'number' && topCard.type === 'number') {
    return card.value === topCard.value;
  }
  return card.type === topCard.type && card.type !== 'number';
}

export function nextColor() {
  return COLORS[randomInt(COLORS.length)];
}
