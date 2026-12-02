export const colorNames = {
  red: 'Красный',
  yellow: 'Жёлтый',
  green: 'Зелёный',
  blue: 'Синий',
};

export function cardSymbol(card) {
  if (card.type === 'number') return String(card.value);
  if (card.type === 'skip') return '⊘';
  if (card.type === 'reverse') return '↻';
  if (card.type === 'draw2') return '+2';
  if (card.type === 'wild') return 'W';
  return '+4';
}

export function cardLabel(card) {
  const color = card.color ? colorNames[card.color] : 'Чёрная';
  const types = {
    skip: 'Пропуск',
    reverse: 'Реверс',
    draw2: 'Плюс две',
    wild: 'Выбор цвета',
    wild4: 'Выбор цвета плюс четыре',
  };
  return `${color} ${card.type === 'number' ? card.value : types[card.type]}`;
}

export function createCardElement(card, extraClass = '') {
  const element = document.createElement('div');
  const colorClass = card.color ? `card-${card.color}` : 'card-wild';
  element.className = `uno-card ${colorClass} ${extraClass}`.trim();
  element.setAttribute('role', 'img');
  element.setAttribute('aria-label', cardLabel(card));
  const symbol = cardSymbol(card);
  const value = document.createElement('span');
  value.className = `card-value ${card.type === 'number' ? '' : 'card-action-symbol'}`;
  value.textContent = symbol;
  const top = document.createElement('span');
  top.className = 'card-corner';
  top.textContent = symbol;
  const bottom = document.createElement('span');
  bottom.className = 'card-corner bottom';
  bottom.textContent = symbol;
  element.append(top, value, bottom);
  return element;
}
