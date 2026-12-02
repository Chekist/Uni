import { createCardElement, colorNames, cardLabel } from './cards.js';
import { createConnection } from './transport.js';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const socket = createConnection();
const storage = {
  get(key, fallback = null) {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Приватный режим: игра продолжится без памяти. */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* noop */ }
  },
};

let state = null;
let previousState = null;
let sessionId = storage.get('uno.session');
let playerName = storage.get('uno.name', '');
let soundEnabled = storage.get('uno.sound', 'on') !== 'off';
let audioContext = null;
let pendingWildCard = null;
let activeTab = 'log';
let chatUnread = 0;
let lastChatId = null;
let dismissedChallenge = null;
let dismissedColor = null;
let shownRound = null;
let seenChallengeResult = null;

const stats = (() => {
  try {
    return { rounds: 0, wins: 0, matches: 0, matchWins: 0, bestScore: 0, ...JSON.parse(storage.get('uno.stats', '{}')) };
  } catch {
    return { rounds: 0, wins: 0, matches: 0, matchWins: 0, bestScore: 0 };
  }
})();

function saveStats() {
  storage.set('uno.stats', JSON.stringify(stats));
  renderSavedStats();
}

function renderSavedStats() {
  const element = $('#savedStats');
  if (!stats.rounds) {
    element.hidden = true;
    return;
  }
  element.hidden = false;
  element.replaceChildren();
  const text = document.createElement('span');
  text.textContent = 'Ваша статистика: ';
  const value = document.createElement('b');
  value.textContent = `${stats.wins} побед в ${stats.rounds} раундах · рекорд ${stats.bestScore}`;
  element.append(text, value);
}

function ensureAudio() {
  if (!soundEnabled) return null;
  if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
  if (audioContext.state === 'suspended') audioContext.resume();
  return audioContext;
}

function tone(frequency, duration = 0.08, delay = 0, volume = 0.045) {
  const context = ensureAudio();
  if (!context) return;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0.001, context.currentTime + delay);
  gain.gain.exponentialRampToValueAtTime(volume, context.currentTime + delay + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + delay + duration);
  oscillator.connect(gain).connect(context.destination);
  oscillator.start(context.currentTime + delay);
  oscillator.stop(context.currentTime + delay + duration + 0.02);
}

function playSound(name) {
  if (!soundEnabled) return;
  if (name === 'card') { tone(260, .07); tone(390, .08, .045); }
  if (name === 'draw') tone(150, .11);
  if (name === 'turn') { tone(520, .09); tone(690, .12, .09); }
  if (name === 'uno') { tone(440, .09); tone(660, .15, .1); }
  if (name === 'win') [392, 523, 659, 784].forEach((note, index) => tone(note, .2, index * .11));
  if (name === 'error') tone(125, .16);
}

function updateSoundButtons() {
  $$('.sound-toggle').forEach((button) => {
    button.setAttribute('aria-label', soundEnabled ? 'Выключить звук' : 'Включить звук');
    button.title = soundEnabled ? 'Выключить звук' : 'Включить звук';
    button.querySelector('use').setAttribute('href', soundEnabled ? '#i-sound' : '#i-mute');
    button.classList.toggle('is-muted', !soundEnabled);
  });
}

function updateNetworkCopy() {
  const note = $('#networkNote');
  if (socket.mode !== 'p2p') {
    note.hidden = true;
    return;
  }
  note.hidden = false;
  note.textContent = 'Первый вошедший создаёт P2P-комнату и должен держать вкладку открытой. Для соединения нужен интернет; ссылка приглашения содержит код комнаты.';
}

function toast(message, type = 'info') {
  const element = document.createElement('div');
  element.className = `toast ${type === 'error' ? 'error' : ''}`;
  element.textContent = message;
  $('#toastRegion').append(element);
  setTimeout(() => element.remove(), 3600);
}

function openDialog(dialog) {
  if (dialog && !dialog.open) dialog.showModal();
}

function closeDialog(dialog) {
  if (dialog?.open) dialog.close();
}

function emitAction(event, payload) {
  ensureAudio();
  socket.emit(event, payload);
}

function playerById(id) {
  return state?.players.find((player) => player.id === id);
}

function me() {
  return playerById(state?.youId);
}

function pluralCards(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} карта`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} карты`;
  return `${count} карт`;
}

function initials(name) {
  return name.split(' ').map((part) => part[0]).join('').slice(0, 2).toLocaleUpperCase();
}

function makeAvatar(player) {
  const avatar = document.createElement('span');
  avatar.className = `avatar avatar-${player.avatar}`;
  avatar.textContent = initials(player.name);
  return avatar;
}

function join(name, existingSession = null) {
  const cleanName = name.trim().replace(/\s+/g, ' ');
  if (cleanName.length < 2 || cleanName.length > 18) {
    $('#joinError').textContent = 'Введите имя длиной от 2 до 18 символов.';
    $('#joinError').hidden = false;
    return;
  }
  $('#joinError').hidden = true;
  $('#joinButton').disabled = true;
  $('#joinButton span').textContent = 'Подключаем…';
  playerName = cleanName;
  socket.emit('join', { name: cleanName, sessionId: existingSession });
}

$('#nameInput').value = playerName;
$('#nameCounter').textContent = `${playerName.length}/18`;
renderSavedStats();
updateSoundButtons();
updateNetworkCopy();

$('#nameInput').addEventListener('input', (event) => {
  $('#nameCounter').textContent = `${event.target.value.length}/18`;
  $('#joinError').hidden = true;
});

$('#joinForm').addEventListener('submit', (event) => {
  event.preventDefault();
  ensureAudio();
  join($('#nameInput').value, sessionId);
});

socket.on('connect', () => {
  $('#connectionBanner').hidden = true;
  if (sessionId && playerName) join(playerName, sessionId);
});

socket.on('disconnect', () => {
  if (state) $('#connectionBanner').hidden = false;
});

socket.on('session', ({ sessionId: id, name }) => {
  sessionId = id;
  playerName = name;
  storage.set('uno.session', id);
  storage.set('uno.name', name);
  $('#nameInput').value = name;
  $('#joinButton').disabled = false;
  $('#joinButton span').textContent = 'Войти в комнату';
});

socket.on('joinError', (message) => {
  if (sessionId) {
    sessionId = null;
    storage.remove('uno.session');
  }
  state = null;
  $('#welcomeScreen').hidden = false;
  $('#roomScreen').hidden = true;
  $('#joinError').textContent = message;
  $('#joinError').hidden = false;
  $('#joinButton').disabled = false;
  $('#joinButton span').textContent = 'Войти в комнату';
});

socket.on('actionError', (message) => {
  toast(message, 'error');
  playSound('error');
});

socket.on('left', ({ canRejoin = false } = {}) => {
  if (!canRejoin) {
    sessionId = null;
    storage.remove('uno.session');
  }
  state = null;
  previousState = null;
  $('#roomScreen').hidden = true;
  $('#welcomeScreen').hidden = false;
  $$('.modal[open]').forEach(closeDialog);
});

socket.on('state', (nextState) => {
  previousState = state;
  state = nextState;
  $('#welcomeScreen').hidden = true;
  $('#roomScreen').hidden = false;

  if (previousState?.phase === 'playing' && (state.phase === 'roundOver' || state.phase === 'matchOver')) {
    const previousMe = previousState.players.find((player) => player.id === state.youId);
    if (previousMe?.status === 'active') {
      stats.rounds += 1;
      if (state.roundWinnerId === state.youId) stats.wins += 1;
      const score = me()?.score || 0;
      stats.bestScore = Math.max(stats.bestScore, score);
      if (state.phase === 'matchOver') {
        stats.matches += 1;
        if (state.matchWinnerId === state.youId) stats.matchWins += 1;
      }
      saveStats();
    }
  }

  if (previousState) {
    if (previousState.topCard?.id !== state.topCard?.id) playSound('card');
    if (previousState.drawCount !== state.drawCount) playSound('draw');
    if (previousState.currentPlayerId !== state.currentPlayerId && state.currentPlayerId === state.youId) playSound('turn');
    const previousUno = previousState.players.find((player) => player.id === state.youId)?.saidUno;
    if (!previousUno && me()?.saidUno) playSound('uno');
    if (state.roundWinnerId === state.youId && previousState.roundWinnerId !== state.roundWinnerId) playSound('win');
  }

  const newestChat = state.chat.at(-1)?.id || null;
  if (lastChatId && newestChat !== lastChatId && activeTab !== 'chat') {
    chatUnread += 1;
  }
  lastChatId = newestChat;
  renderAll();
});

function renderAll() {
  if (!state) return;
  const lobby = state.phase === 'lobby';
  $('#lobbyView').hidden = !lobby;
  $('#gameView').hidden = lobby;
  const roomLabel = socket.mode === 'p2p' ? `Комната ${socket.roomCode}` : 'Лобби';
  $('#roundBadge').textContent = lobby
    ? `${roomLabel} · ${state.stacking ? 'штрафы складываются' : 'стандартные правила'}`
    : `Раунд ${state.round} · до ${state.targetScore} очков${state.stacking ? ' · складывание' : ''}`;
  if (lobby) {
    renderLobby();
    closeDialog($('#roundDialog'));
  } else {
    renderGame();
    renderRoundDialog();
  }
  renderLog();
  renderChat();
  renderChallenge();
  renderChallengeResult();
}

function renderLobby() {
  if (socket.mode === 'p2p') {
    $('#lobbyTipText').textContent = socket.isHost
      ? 'Вы храните комнату: не закрывайте и не обновляйте эту вкладку до конца партии. Пригласительная ссылка содержит её код.'
      : 'Комната хранится во вкладке её создателя. Если он выйдет, понадобится новая комната. Имя и статистика сохраняются в вашем браузере.';
  }
  $('#stackingToggle').checked = state.stacking;
  $('#stackingToggle').disabled = false;
  $('#stackingStatus').classList.toggle('is-enabled', state.stacking);
  $('#stackingStatus').textContent = state.stacking
    ? 'Дополнительное правило включено. Изменение настройки сбрасывает готовность всех.'
    : 'Стандартный режим: штрафы не складываются.';
  const players = state.players.filter((player) => player.status === 'active');
  const botCount = players.filter((player) => player.isBot).length;
  $('#addBotBtn').disabled = players.length >= state.maxPlayers;
  $('#addBotBtn span').textContent = players.length >= state.maxPlayers ? 'Стол заполнен' : 'Добавить бота';
  $('#botStatus').textContent = botCount
    ? `Ботов за столом: ${botCount}. Они ходят самостоятельно и всегда готовы.`
    : 'Добавьте двух ботов — и можно играть одному.';
  $('#lobbyCount').textContent = players.length;
  const readyCount = players.filter((player) => player.ready).length;
  $('#lobbyHint').textContent = players.length < state.minPlayers
    ? `Добавьте людей или ботов: не хватает ${state.minPlayers - players.length}. Партия начнётся, когда все будут готовы.`
    : `Готовы ${readyCount} из ${players.length}. ${readyCount === players.length ? 'Начинаем!' : 'Ждём остальных участников.'}`;
  const container = $('#lobbyPlayers');
  container.replaceChildren();
  for (const player of players) {
    const row = document.createElement('article');
    row.className = `lobby-player ${player.ready ? 'is-ready' : ''}`;
    const info = document.createElement('div');
    info.className = 'lobby-player-info';
    const name = document.createElement('strong');
    name.textContent = `${player.name}${player.id === state.youId ? ' (вы)' : ''}`;
    const status = document.createElement('span');
    status.textContent = player.id === state.youId ? 'Ваше место за столом' : player.isBot ? 'Автоматический игрок' : 'Участник комнаты';
    info.append(name, status);
    const readiness = document.createElement('span');
    readiness.className = 'ready-status';
    readiness.textContent = player.ready ? 'Готов' : 'Не готов';
    if (player.ready) {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.innerHTML = '<use href="#i-check"/>';
      readiness.prepend(icon);
    }
    row.append(makeAvatar(player), info, readiness);
    if (player.isBot) {
      const remove = document.createElement('button');
      remove.className = 'remove-bot-button';
      remove.type = 'button';
      remove.textContent = 'Убрать';
      remove.setAttribute('aria-label', `Убрать ${player.name} из комнаты`);
      remove.addEventListener('click', () => emitAction('removeBot', { botId: player.id }));
      row.append(remove);
    }
    container.append(row);
  }
  const my = me();
  $('#readyButton').classList.toggle('is-ready', my?.ready);
  $('#readyButton span').textContent = my?.ready ? 'Отменить готовность' : 'Я готов';
}

function renderGame() {
  const my = me();
  const waiting = state.you?.status === 'waiting';
  $('#waitingBanner').hidden = !waiting;
  renderScoreboard();
  renderOpponents();
  renderHand();

  $('#drawCount').textContent = state.drawCount;
  $('#discardCount').textContent = state.discardCount;
  $('#discardCard').replaceChildren();
  if (state.topCard) $('#discardCard').append(createCardElement(state.topCard));
  $('#directionBadge').classList.toggle('reverse', state.direction === -1);
  const indicator = $('#colorIndicator');
  indicator.hidden = !state.currentColor;
  if (state.currentColor) {
    indicator.style.setProperty('--chosen-color', `var(--card-${state.currentColor})`);
    indicator.textContent = colorNames[state.currentColor];
  }

  const current = playerById(state.currentPlayerId);
  const myTurn = state.currentPlayerId === state.youId && !waiting;
  const turnBanner = $('#turnBanner');
  turnBanner.classList.toggle('my-turn', myTurn);
  if (state.pendingChallenge) {
    const pending = state.pendingChallenge;
    const target = playerById(pending.targetId);
    turnBanner.textContent = pending.canRespond
      ? (pending.amount > 4 ? `Цепочка +${pending.amount}: добавьте +4 или ответьте на штраф` : 'Решите: принять +4 или оспорить')
      : `${target?.name || 'Игрок'} отвечает на +${pending.amount}`;
  } else if (state.pendingPenalty) {
    const pending = state.pendingPenalty;
    const target = playerById(pending.targetId);
    turnBanner.textContent = pending.canRespond
      ? `Цепочка +${pending.amount}: ответьте +2 или возьмите карты`
      : `${target?.name || 'Игрок'} отвечает на цепочку +${pending.amount}`;
  } else if (state.openingColorChooser) {
    turnBanner.textContent = state.openingColorChooser === state.youId ? 'Выберите начальный цвет' : 'Выбирают начальный цвет';
  } else {
    turnBanner.textContent = myTurn ? 'Ваш ход' : `Ход: ${current?.name || '—'}`;
  }
  $('#ownTurnHint').textContent = waiting ? 'Режим наблюдения'
    : state.pendingPenalty?.canRespond ? (state.pendingPenalty.canStack ? `Положите +2 или примите +${state.pendingPenalty.amount}` : `Примите штраф +${state.pendingPenalty.amount}`)
      : state.pendingChallenge?.canRespond && state.pendingChallenge.canStack ? 'Можно добавить +4 или ответить в окне'
        : myTurn ? 'Выберите карту или возьмите из колоды' : 'Ожидайте свой ход';
  $('#ownTurnHint').classList.toggle('is-active', myTurn);

  const choosingOpening = state.openingColorChooser === state.youId;
  if (choosingOpening && dismissedColor !== `opening-${state.round}`) {
    pendingWildCard = null;
    $('#colorDialogHint').textContent = 'Выберите цвет, с которого начнётся раунд.';
    openDialog($('#colorDialog'));
  }
  $('#drawButton').disabled = !state.canDraw && !choosingOpening;
  $('#drawButton').textContent = choosingOpening ? 'Выбрать цвет'
    : state.pendingPenalty?.canRespond ? `Взять ${pluralCards(state.pendingPenalty.amount)}` : 'Взять карту';
  $('#drawPileBtn').disabled = !state.canDraw;
  $('#drawPileBtn').setAttribute('aria-label', state.pendingPenalty?.canRespond
    ? `Принять штраф: взять ${pluralCards(state.pendingPenalty.amount)}` : 'Взять карту из колоды');
  $('#passButton').disabled = !state.canPass;
  const canUno = !waiting && !my?.saidUno && ((state.hand.length === 2 && myTurn) || (state.hand.length === 1 && my?.unoVulnerable));
  $('#unoButton').disabled = !canUno;
  $('#respondChallengeBtn').hidden = !state.pendingChallenge?.canRespond;
  $('#respondChallengeBtn').textContent = state.pendingChallenge?.amount > 4
    ? `Ответить на цепочку +${state.pendingChallenge.amount}` : 'Ответить на +4';
}

function renderScoreboard() {
  const container = $('#scoreboard');
  container.replaceChildren();
  const heading = document.createElement('div');
  heading.className = 'score-heading';
  const label = document.createElement('span');
  label.textContent = 'СЧЁТ ПАРТИИ';
  const target = document.createElement('span');
  target.textContent = `ЦЕЛЬ ${state.targetScore}`;
  heading.append(label, target);
  container.append(heading);
  for (const player of state.players.filter((item) => item.status === 'active')) {
    const row = document.createElement('div');
    row.className = `score-row ${player.id === state.youId ? 'is-you' : ''}`;
    const name = document.createElement('span');
    name.textContent = `${player.name}${player.id === state.youId ? ' (вы)' : ''}`;
    const score = document.createElement('strong');
    score.textContent = player.score;
    row.append(name, score);
    container.append(row);
  }
}

function renderOpponents() {
  const container = $('#opponents');
  container.replaceChildren();
  const active = state.players.filter((player) => player.status === 'active');
  const opponents = active.filter((player) => player.id !== state.youId);
  opponents.forEach((player, index) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(opponents.length, 1);
    const seat = document.createElement('article');
    seat.className = `opponent ${player.isCurrent ? 'is-current' : ''}`;
    seat.style.setProperty('--x', `${50 + 41 * Math.cos(angle)}%`);
    seat.style.setProperty('--y', `${47 + 34 * Math.sin(angle)}%`);
    const info = document.createElement('div');
    info.className = 'opponent-info';
    const name = document.createElement('strong');
    name.textContent = player.name;
    const cards = document.createElement('span');
    cards.className = player.connected ? '' : 'offline-dot';
    cards.textContent = player.connected ? pluralCards(player.handCount) : 'Офлайн · автоход';
    info.append(name, cards);
    const miniatures = document.createElement('div');
    miniatures.className = 'opponent-cards';
    for (let cardIndex = 0; cardIndex < Math.min(player.handCount, 5); cardIndex += 1) {
      const mini = document.createElement('span');
      mini.className = 'mini-card';
      mini.style.setProperty('--r', `${(cardIndex - 2) * 6}deg`);
      miniatures.append(mini);
    }
    seat.append(makeAvatar(player), info, miniatures);
    if (player.unoVulnerable && player.id !== state.youId) {
      const catchButton = document.createElement('button');
      catchButton.className = 'catch-button';
      catchButton.textContent = 'Поймать!';
      catchButton.setAttribute('aria-label', `Поймать ${player.name} без УНО`);
      catchButton.addEventListener('click', () => emitAction('catchUno', { targetId: player.id }));
      seat.append(catchButton);
    }
    container.append(seat);
  });
}

function renderHand() {
  const my = me();
  $('#ownName').textContent = state.you?.status === 'waiting' ? `${state.you.name} · наблюдение` : state.you?.name || 'Вы';
  $('#ownCardCount').textContent = pluralCards(state.hand.length);
  const container = $('#playerHand');
  container.replaceChildren();
  const overlap = state.hand.length > 16 ? -42 : state.hand.length > 11 ? -34 : state.hand.length > 7 ? -25 : -12;
  state.hand.forEach((card, index) => {
    const playable = state.playableCardIds.includes(card.id);
    const button = document.createElement('button');
    button.className = `card-button ${playable ? 'is-playable' : ''} ${state.drawnCardId === card.id ? 'is-drawn' : ''}`;
    button.disabled = !playable;
    button.style.setProperty('--overlap', `${overlap}px`);
    const distance = index - (state.hand.length - 1) / 2;
    button.style.transform = `rotate(${Math.max(-8, Math.min(8, distance * 1.3))}deg)`;
    button.setAttribute('aria-label', `${cardLabel(card)}${playable ? ', можно сыграть' : ''}`);
    button.append(createCardElement(card));
    if (playable) button.addEventListener('click', () => selectCard(card));
    container.append(button);
  });
}

function selectCard(card) {
  if (card.type === 'wild' || card.type === 'wild4') {
    pendingWildCard = card;
    dismissedColor = null;
    $('#colorDialogHint').textContent = `Вы играете «${cardLabel(card)}». Какой цвет будет следующим?`;
    openDialog($('#colorDialog'));
    return;
  }
  emitAction('playCard', { cardId: card.id });
}

function renderLog() {
  const container = $('#gameLog');
  container.replaceChildren();
  for (const entry of state.logs) {
    const item = document.createElement('div');
    item.className = 'log-entry';
    item.textContent = entry.text;
    container.append(item);
  }
  container.scrollTop = container.scrollHeight;
}

function renderChat() {
  const container = $('#chatMessages');
  container.replaceChildren();
  if (!state.chat.length) {
    const empty = document.createElement('p');
    empty.className = 'chat-empty';
    empty.textContent = 'Пока тихо. Напишите первое сообщение.';
    container.append(empty);
  }
  for (const message of state.chat) {
    const item = document.createElement('div');
    item.className = `chat-message ${message.playerId === state.youId ? 'is-own' : ''}`;
    const name = document.createElement('strong');
    name.textContent = message.playerId === state.youId ? 'Вы' : message.name;
    const text = document.createElement('p');
    text.textContent = message.text;
    item.append(name, text);
    container.append(item);
  }
  container.scrollTop = container.scrollHeight;
  $('#chatUnread').hidden = chatUnread === 0;
  $('#chatUnread').textContent = chatUnread;
}

function challengeKey() {
  if (!state.pendingChallenge) return null;
  return `${state.round}-${state.pendingChallenge.attackerId}-${state.pendingChallenge.targetId}-${state.discardCount}`;
}

function renderChallenge() {
  const pending = state.pendingChallenge;
  if (!pending) {
    closeDialog($('#challengeDialog'));
    return;
  }
  const key = challengeKey();
  $('#acceptPenalty').textContent = `+${pending.amount}`;
  $('#failedPenalty').textContent = `+${pending.amount + 2}`;
  $('#acceptDrawFour').textContent = `Принять +${pending.amount}`;
  if (pending.canRespond && dismissedChallenge !== key) {
    const attacker = playerById(pending.attackerId);
    $('#challengeText').textContent = pending.amount > 4
      ? `${attacker?.name || 'Игрок'} добавил последнюю Wild +4, доведя штраф до ${pending.amount}. Оспаривается только его карта: если она нечестна, он возьмёт 4; если честна — вы возьмёте ${pending.amount + 2}. Можно закрыть окно и ответить своей +4.`
      : `${attacker?.name || 'Игрок'} сыграл Wild +4. Если у него была карта предыдущего цвета, оспаривание заставит его взять 4. Иначе возьмёте 6 вы.`;
    openDialog($('#challengeDialog'));
  }
}

function renderChallengeResult() {
  const result = state.lastChallenge;
  if (!result) return;
  const signature = `${state.round}-${result.attackerId}-${result.illegal}-${result.hand.map((card) => card.id).join(',')}`;
  if (seenChallengeResult === signature) return;
  seenChallengeResult = signature;
  $('#challengeResultTitle').textContent = result.illegal ? 'Оспаривание успешно!' : 'Карта была честной';
  $('#challengeResultText').textContent = result.illegal
    ? `У ${result.attackerName} была карта предыдущего цвета. Он берёт 4 карты. Вот его рука после игры +4:`
    : `У ${result.attackerName} не было карты предыдущего цвета. Вы берёте ${result.penalty || 6} карт. Вот его рука после игры +4:`;
  const hand = $('#revealedHand');
  hand.replaceChildren();
  result.hand.forEach((card) => hand.append(createCardElement(card)));
  closeDialog($('#challengeDialog'));
  openDialog($('#challengeResultDialog'));
}

function renderRoundDialog() {
  if (state.phase !== 'roundOver' && state.phase !== 'matchOver') {
    closeDialog($('#roundDialog'));
    return;
  }
  const winner = playerById(state.roundWinnerId);
  const match = state.phase === 'matchOver';
  $('#roundOverline').textContent = match ? 'ПАРТИЯ ЗАВЕРШЕНА' : `РАУНД ${state.round} ЗАВЕРШЁН`;
  $('#roundResultTitle').textContent = winner?.id === state.youId
    ? (match ? 'Победа ваша!' : 'Раунд ваш!')
    : `${winner?.name || 'Игрок'} ${match ? 'выигрывает партию' : 'выигрывает раунд'}`;
  $('#roundResultText').textContent = match
    ? `Финальный счёт: ${winner?.score || 0} очков. Можно начать реванш с той же компанией.`
    : `${winner?.name || 'Победитель'} получает ${state.lastRoundPoints} очков за карты соперников.`;
  const scores = $('#roundScores');
  scores.replaceChildren();
  [...state.players].filter((player) => player.status === 'active').sort((a, b) => b.score - a.score).forEach((player) => {
    const row = document.createElement('div');
    row.className = 'round-score-row';
    const name = document.createElement('span');
    name.textContent = `${player.name}${player.id === state.youId ? ' (вы)' : ''}`;
    const score = document.createElement('strong');
    score.textContent = `${player.score} / ${state.targetScore}`;
    row.append(name, score);
    scores.append(row);
  });

  const button = $('#nextRoundButton');
  const my = me();
  if (match) {
    button.disabled = false;
    button.textContent = 'Начать реванш';
    $('#nextRoundHint').textContent = 'После реванша все снова подтвердят готовность в лобби.';
  } else if (state.you.status === 'waiting') {
    button.disabled = true;
    button.textContent = 'Вы войдёте в следующем раунде';
    $('#nextRoundHint').textContent = 'Участники текущего раунда подтверждают продолжение.';
  } else {
    button.disabled = false;
    button.textContent = my?.nextReady ? 'Отменить готовность' : 'Готов к следующему раунду';
    const active = state.players.filter((player) => player.status === 'active');
    const ready = active.filter((player) => player.nextReady).length;
    $('#nextRoundHint').textContent = `Готовы ${ready} из ${active.length}. Опоздавшие зрители присоединятся автоматически.`;
  }

  const key = `${state.phase}-${state.round}-${state.roundWinnerId}`;
  if (shownRound !== key) {
    shownRound = key;
    openDialog($('#roundDialog'));
  }
}

$('#readyButton').addEventListener('click', () => emitAction('ready'));
$('#stackingToggle').addEventListener('change', () => {
  $('#stackingToggle').disabled = true;
  emitAction('toggleStacking');
});
$('#addBotBtn').addEventListener('click', () => {
  $('#addBotBtn').disabled = true;
  emitAction('addBot');
});
$('#drawPileBtn').addEventListener('click', () => emitAction('drawCard'));
$('#drawButton').addEventListener('click', () => {
  if (state?.openingColorChooser === state.youId) {
    pendingWildCard = null;
    dismissedColor = null;
    $('#colorDialogHint').textContent = 'Выберите цвет, с которого начнётся раунд.';
    openDialog($('#colorDialog'));
  } else {
    emitAction('drawCard');
  }
});
$('#passButton').addEventListener('click', () => emitAction('passTurn'));
$('#unoButton').addEventListener('click', () => emitAction('callUno'));
$('#acceptDrawFour').addEventListener('click', () => {
  closeDialog($('#challengeDialog'));
  emitAction('drawFourResponse', { challenge: false });
});
$('#challengeDrawFour').addEventListener('click', () => {
  closeDialog($('#challengeDialog'));
  emitAction('drawFourResponse', { challenge: true });
});
$('#respondChallengeBtn').addEventListener('click', () => {
  dismissedChallenge = null;
  renderChallenge();
});
$('#nextRoundButton').addEventListener('click', () => {
  emitAction(state.phase === 'matchOver' ? 'rematch' : 'nextRound');
  if (state.phase === 'matchOver') closeDialog($('#roundDialog'));
});

$$('[data-color]').forEach((button) => button.addEventListener('click', () => {
  const color = button.dataset.color;
  closeDialog($('#colorDialog'));
  if (pendingWildCard) {
    emitAction('playCard', { cardId: pendingWildCard.id, color });
    pendingWildCard = null;
  } else {
    emitAction('openingColor', { color });
  }
}));

$('#colorDialog').addEventListener('close', () => {
  if (state?.openingColorChooser === state.youId) dismissedColor = `opening-${state.round}`;
  pendingWildCard = null;
});
$('#challengeDialog').addEventListener('close', () => {
  dismissedChallenge = challengeKey();
});

$$('[data-open-rules]').forEach((button) => button.addEventListener('click', () => openDialog($('#rulesDialog'))));
$$('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
$$('.modal').forEach((dialog) => dialog.addEventListener('click', (event) => {
  if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog(dialog);
  }
}));

$$('.sound-toggle').forEach((button) => button.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  storage.set('uno.sound', soundEnabled ? 'on' : 'off');
  updateSoundButtons();
  if (soundEnabled) playSound('turn');
}));

function switchTab(tab) {
  activeTab = tab;
  const chat = tab === 'chat';
  $('#logPanel').hidden = chat;
  $('#chatPanel').hidden = !chat;
  $('#logTab').classList.toggle('active', !chat);
  $('#chatTab').classList.toggle('active', chat);
  $('#logTab').setAttribute('aria-selected', String(!chat));
  $('#chatTab').setAttribute('aria-selected', String(chat));
  if (chat) {
    chatUnread = 0;
    renderChat();
  }
}
$('#logTab').addEventListener('click', () => switchTab('log'));
$('#chatTab').addEventListener('click', () => switchTab('chat'));
$('#chatForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('#chatInput');
  const text = input.value.trim();
  if (!text) return;
  emitAction('chat', { text });
  input.value = '';
});

$('#copyInviteBtn').addEventListener('click', async () => {
  const link = socket.getInviteLink() || location.href;
  try {
    await navigator.clipboard.writeText(link);
    toast('Ссылка на комнату скопирована.');
  } catch {
    const input = document.createElement('input');
    input.value = link;
    document.body.append(input);
    input.select();
    document.execCommand('copy');
    input.remove();
    toast('Ссылка на комнату скопирована.');
  }
});

$('#leaveBtn').addEventListener('click', () => {
  $('#leaveText').textContent = socket.mode === 'p2p' && socket.isHost
    ? 'Вы храните P2P-комнату. После выхода или закрытия вкладки связь прекратится для всей компании, а текущая партия будет потеряна.'
    : state?.phase === 'playing' && state.you?.status === 'active'
      ? 'Во время раунда ваши ходы будут выполняться автоматически. По этой сессии можно вернуться, пока идёт партия.'
      : 'Вы выйдете из комнаты. Имя и локальная статистика останутся в браузере.';
  openDialog($('#leaveDialog'));
});
$('#confirmLeaveBtn').addEventListener('click', () => {
  closeDialog($('#leaveDialog'));
  socket.emit('leave');
});

document.addEventListener('keydown', (event) => {
  if (!state || event.target.matches('input, textarea') || $('.modal[open]')) return;
  if (event.key.toLocaleLowerCase() === 'u' || event.key.toLocaleLowerCase() === 'г') {
    if (!$('#unoButton').disabled) $('#unoButton').click();
  }
  if (event.key.toLocaleLowerCase() === 'd' || event.key.toLocaleLowerCase() === 'в') {
    if (!$('#drawButton').disabled) $('#drawButton').click();
  }
});

// При первом посещении игрок остаётся на экране имени; сохранённая сессия входит автоматически.
if (sessionId && playerName && socket.connected) join(playerName, sessionId);
