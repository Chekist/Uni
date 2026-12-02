import test from 'node:test';
import assert from 'node:assert/strict';
import { GameRoom } from '../server/GameRoom.js';
import { BotController } from '../server/BotController.js';
import { createDeck, canPlay } from '../server/deck.js';

let serial = 1000;
const card = (color, type, value = null) => ({ id: `test-${serial++}`, color, type, value });
const join = (room, name) => room.join({ name, socketId: `socket-${name}` }).player;

function roomWithPlayers(count = 3) {
  const room = new GameRoom();
  const players = Array.from({ length: count }, (_, index) => join(room, `Игрок${index + 1}`));
  return { room, players };
}

function startedRoom() {
  const context = roomWithPlayers(3);
  for (const player of context.players) context.room.toggleReady(player.id);
  assert.equal(context.room.phase, 'playing');
  resetTable(context.room, context.players);
  return context;
}

function resetTable(room, players) {
  room.turnOrder = players.map((player) => player.id);
  room.currentPos = 0;
  room.direction = 1;
  room.pendingChallenge = null;
  room.pendingPenalty = null;
  room.openingColorChooser = null;
  room.turnHasDrawn = false;
  room.drawnCardId = null;
  room.discardPile = [card('red', 'number', 5)];
  room.currentColor = 'red';
  room.drawPile = createDeck();
  for (const player of players) {
    player.hand = [card('blue', 'number', 1), card('green', 'number', 2)];
    player.saidUno = false;
    player.unoVulnerable = false;
  }
}

test('классическая колода содержит 108 карт', () => {
  const deck = createDeck();
  assert.equal(deck.length, 108);
  assert.equal(deck.filter((c) => c.type === 'wild').length, 4);
  assert.equal(deck.filter((c) => c.type === 'wild4').length, 4);
  assert.equal(deck.filter((c) => c.type === 'number').length, 76);
  assert.equal(new Set(deck.map((c) => c.id)).size, 108);
});

test('карты сопоставляются по цвету, числу и символу', () => {
  const top = card('red', 'number', 5);
  assert.equal(canPlay(card('red', 'number', 9), top, 'red'), true);
  assert.equal(canPlay(card('blue', 'number', 5), top, 'red'), true);
  assert.equal(canPlay(card('blue', 'number', 6), top, 'red'), false);
  assert.equal(canPlay(card(null, 'wild'), top, 'red'), true);
  assert.equal(canPlay(card(null, 'wild4'), top, 'red'), true);
});

test('игра начинается только после готовности минимум трёх игроков', () => {
  const { room, players } = roomWithPlayers(2);
  room.toggleReady(players[0].id);
  room.toggleReady(players[1].id);
  assert.equal(room.phase, 'lobby');
  const third = join(room, 'Третий');
  room.toggleReady(third.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.activePlayers().length, 3);
  assert.ok(room.activePlayers().every((p) => p.hand.length >= 7));
});

test('опоздавший входит в очередь, а лимит комнаты — 10 участников', () => {
  const { room } = startedRoom();
  const late = join(room, 'Опоздавший');
  assert.equal(late.status, 'waiting');
  for (let index = 5; index <= 10; index += 1) join(room, `Игрок${index}`);
  const overflow = room.join({ name: 'Лишний', socketId: 'extra' });
  assert.equal(overflow.ok, false);
  assert.equal(room.players.size, 10);
});

test('реверс меняет направление, а пропуск и +2 не складываются', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  a.hand = [card('red', 'reverse'), card('blue', 'number', 1)];
  room.playCard(a.id, a.hand[0].id);
  assert.equal(room.direction, -1);
  assert.equal(room.currentPlayerId(), c.id);

  resetTable(room, players);
  b.hand.push(card('blue', 'draw2'));
  a.hand = [card('red', 'draw2'), card('blue', 'number', 1)];
  room.playCard(a.id, a.hand[0].id);
  assert.equal(b.hand.length, 5);
  assert.equal(room.currentPlayerId(), c.id);
  assert.equal(room.playCard(b.id, b.hand.at(-1).id).ok, false);
});

test('после взятия можно сыграть только взятую карту', () => {
  const { room, players } = startedRoom();
  const [a, b] = players;
  const oldCard = card('blue', 'number', 5);
  const drawn = card('red', 'number', 9);
  a.hand = [oldCard, card('green', 'number', 2)];
  room.drawPile.push(drawn);
  assert.equal(room.drawCard(a.id).ok, true);
  assert.equal(room.currentPlayerId(), a.id);
  assert.equal(room.playCard(a.id, oldCard.id).ok, false);
  assert.equal(room.playCard(a.id, drawn.id).ok, true);
  assert.equal(room.currentPlayerId(), b.id);
});

test('неподходящая взятая карта автоматически завершает ход', () => {
  const { room, players } = startedRoom();
  const [a, b] = players;
  room.drawPile.push(card('blue', 'number', 8));
  room.drawCard(a.id);
  assert.equal(a.hand.length, 3);
  assert.equal(room.currentPlayerId(), b.id);
  assert.equal(room.turnHasDrawn, false);
});

test('неудачное оспаривание +4 даёт шесть карт и пропуск хода', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  const wild = card(null, 'wild4');
  a.hand = [wild, card('blue', 'number', 7)];
  room.playCard(a.id, wild.id, 'green');
  assert.equal(room.pendingChallenge.targetId, b.id);
  room.resolveDrawFour(b.id, true);
  assert.equal(b.hand.length, 8);
  assert.equal(room.currentPlayerId(), c.id);
  assert.equal(room.lastChallenge.illegal, false);
});

test('успешное оспаривание +4 штрафует сыгравшего и передаёт ход цели', () => {
  const { room, players } = startedRoom();
  const [a, b] = players;
  const wild = card(null, 'wild4');
  a.hand = [wild, card('red', 'number', 1), card('blue', 'number', 2)];
  room.playCard(a.id, wild.id, 'green');
  room.resolveDrawFour(b.id, true);
  assert.equal(a.hand.length, 6);
  assert.equal(b.hand.length, 2);
  assert.equal(room.currentPlayerId(), b.id);
  assert.equal(room.currentColor, 'green');
});

test('последняя +2 всё равно штрафует соперника и влияет на очки', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  b.hand = [];
  c.hand = [];
  room.drawPile = [card(null, 'wild'), card('red', 'number', 9)];
  const draw2 = card('red', 'draw2');
  a.hand = [draw2];
  room.playCard(a.id, draw2.id);
  assert.equal(b.hand.length, 2);
  assert.equal(room.phase, 'roundOver');
  assert.equal(room.roundWinnerId, a.id);
  assert.equal(room.lastRoundPoints, 59);
});

test('последняя +4 при неудачном оспаривании завершает раунд после шести карт', () => {
  const { room, players } = startedRoom();
  const [a, b] = players;
  const wild = card(null, 'wild4');
  a.hand = [wild];
  room.playCard(a.id, wild.id, 'yellow');
  room.resolveDrawFour(b.id, true);
  assert.equal(b.hand.length, 8);
  assert.equal(room.phase, 'roundOver');
  assert.equal(room.roundWinnerId, a.id);
});

test('пропущенное УНО можно поймать до начала следующего хода', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  const played = card('red', 'number', 6);
  a.hand = [played, card('blue', 'number', 1)];
  room.playCard(a.id, played.id);
  assert.equal(a.unoVulnerable, true);
  assert.equal(room.catchUno(c.id, a.id).ok, true);
  assert.equal(a.hand.length, 3);
  assert.equal(a.unoVulnerable, false);
});

test('после начала следующего хода поймать пропущенное УНО нельзя', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  const played = card('red', 'number', 6);
  a.hand = [played, card('blue', 'number', 1)];
  room.playCard(a.id, played.id);
  room.drawPile.push(card('green', 'number', 8));
  room.drawCard(b.id);
  assert.equal(room.catchUno(c.id, a.id).ok, false);
});

test('своевременное УНО защищает от штрафа', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  const played = card('red', 'number', 6);
  a.hand = [played, card('blue', 'number', 1)];
  room.callUno(a.id);
  room.playCard(a.id, played.id);
  assert.equal(a.saidUno, true);
  assert.equal(room.catchUno(c.id, a.id).ok, false);
  assert.equal(a.hand.length, 1);
  assert.equal(room.currentPlayerId(), b.id);
});

test('победитель получает очки за руки соперников, партия идёт до 500', () => {
  const { room, players } = startedRoom();
  const [a, b, c] = players;
  a.score = 480;
  a.hand = [card('red', 'number', 5)];
  b.hand = [card(null, 'wild')];
  c.hand = [card('blue', 'skip')];
  room.playCard(a.id, a.hand[0].id);
  assert.equal(room.phase, 'matchOver');
  assert.equal(a.score, 550);
  assert.equal(room.matchWinnerId, a.id);
});

test('пустая колода восстанавливается из сброса, верхняя карта сохраняется', () => {
  const { room, players } = startedRoom();
  const [a] = players;
  const top = room.discardPile[0];
  room.discardPile = [card('blue', 'number', 2), card('green', 'skip'), top];
  room.drawPile = [];
  room.drawCard(a.id);
  assert.equal(room.discardPile[0], top);
  assert.equal(room.discardPile.length, 1);
  assert.equal(a.hand.length, 3);
});

test('сессия восстанавливается после отключения', () => {
  const { room, players } = startedRoom();
  const [a] = players;
  room.disconnect(a.id);
  assert.equal(a.connected, false);
  const result = room.join({ sessionId: a.id, socketId: 'new-socket' });
  assert.equal(result.ok, true);
  assert.equal(result.reconnected, true);
  assert.equal(a.socketId, 'new-socket');
  assert.equal(a.connected, true);
});


test('настройка складывания доступна в лобби и сбрасывает готовность', () => {
  const { room, players } = roomWithPlayers(3);
  room.toggleReady(players[0].id);
  room.toggleReady(players[1].id);
  assert.equal(room.toggleStacking(players[2].id).ok, true);
  assert.equal(room.stacking, true);
  assert.ok(players.every((player) => !player.ready));
  assert.equal(room.getState(players[0].id).stacking, true);
  for (const player of players) room.toggleReady(player.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.toggleStacking(players[0].id).ok, false);
  assert.equal(room.stacking, true);
});

test('при включённом правиле +2 складываются, а следующий принимает сумму', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card('red', 'draw2');
  const second = card('blue', 'draw2');
  a.hand = [first, card('blue', 'number', 1)];
  b.hand = [second, card('green', 'number', 2)];
  c.hand = [card(null, 'wild4'), card('green', 'number', 7)];
  room.playCard(a.id, first.id);
  assert.equal(room.pendingPenalty.amount, 2);
  assert.equal(room.currentPlayerId(), b.id);
  assert.equal(b.hand.length, 2);
  assert.deepEqual(room.getState(b.id).playableCardIds, [second.id]);
  room.playCard(b.id, second.id);
  assert.equal(room.pendingPenalty.amount, 4);
  assert.equal(room.currentPlayerId(), c.id);
  assert.equal(room.playCard(c.id, c.hand[0].id, 'blue').ok, false);
  room.drawCard(c.id);
  assert.equal(c.hand.length, 6);
  assert.equal(room.pendingPenalty, null);
  assert.equal(room.currentPlayerId(), a.id);
});

test('две +4 передают суммарный штраф восьми карт', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card(null, 'wild4');
  const second = card(null, 'wild4');
  a.hand = [first, card('blue', 'number', 1)];
  b.hand = [second, card('yellow', 'number', 2)];
  c.hand = [card('green', 'number', 3), card('blue', 'number', 4)];
  room.playCard(a.id, first.id, 'green');
  assert.equal(room.playCard(b.id, second.id, 'red').ok, true);
  assert.equal(room.pendingChallenge.amount, 8);
  assert.equal(room.getState(c.id).pendingChallenge.canRespond, true);
  room.resolveDrawFour(c.id, false);
  assert.equal(c.hand.length, 10);
  assert.equal(room.currentPlayerId(), a.id);
  assert.equal(room.pendingChallenge, null);
});

test('неудачное оспаривание последней +4 добавляет две карты к цепочке', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card(null, 'wild4');
  const second = card(null, 'wild4');
  a.hand = [first, card('blue', 'number', 1)];
  b.hand = [second, card('yellow', 'number', 2)];
  c.hand = [card('green', 'number', 3), card('blue', 'number', 4)];
  room.playCard(a.id, first.id, 'green');
  room.playCard(b.id, second.id, 'red');
  room.resolveDrawFour(c.id, true);
  assert.equal(c.hand.length, 12);
  assert.equal(room.lastChallenge.penalty, 10);
  assert.equal(room.lastChallenge.illegal, false);
  assert.equal(room.currentPlayerId(), a.id);
});

test('оспаривается только последняя +4: нечестный автор берёт четыре', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card(null, 'wild4');
  const second = card(null, 'wild4');
  a.hand = [first, card('blue', 'number', 1)];
  b.hand = [second, card('green', 'number', 8), card('yellow', 'number', 2)];
  c.hand = [card('green', 'number', 3), card('blue', 'number', 4)];
  room.playCard(a.id, first.id, 'green');
  room.playCard(b.id, second.id, 'red');
  room.resolveDrawFour(c.id, true);
  assert.equal(b.hand.length, 6);
  assert.equal(c.hand.length, 2);
  assert.equal(room.lastChallenge.illegal, true);
  assert.equal(room.currentPlayerId(), c.id);
});

test('последняя +2 ждёт завершения цепочки перед победой', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card('red', 'draw2');
  const second = card('blue', 'draw2');
  a.hand = [first];
  b.hand = [second, card('yellow', 'number', 2)];
  c.hand = [];
  room.playCard(a.id, first.id);
  assert.equal(room.phase, 'playing');
  assert.deepEqual(room.pendingPenalty.finishers, [a.id]);
  room.playCard(b.id, second.id);
  room.drawCard(c.id);
  assert.equal(c.hand.length, 4);
  assert.equal(room.phase, 'roundOver');
  assert.equal(room.roundWinnerId, a.id);
});

test('отключённый игрок автоматически принимает цепочку +2', () => {
  const { room, players } = startedRoom();
  room.stacking = true;
  const [a, b, c] = players;
  const first = card('red', 'draw2');
  a.hand = [first, card('blue', 'number', 1)];
  b.hand = [card('blue', 'draw2'), card('green', 'number', 2)];
  room.playCard(a.id, first.id);
  room.disconnect(b.id);
  assert.equal(b.hand.length, 4);
  assert.equal(room.pendingPenalty, null);
  assert.equal(room.currentPlayerId(), c.id);
});


function startedBotRoom() {
  const room = new GameRoom();
  const human = join(room, 'Человек');
  const firstBot = room.addBot(human.id).player;
  const secondBot = room.addBot(human.id).player;
  const players = [human, firstBot, secondBot];
  room.toggleReady(human.id);
  assert.equal(room.phase, 'playing');
  resetTable(room, players);
  return { room, human, firstBot, secondBot, players };
}

test('один человек может начать партию с двумя ботами', () => {
  const room = new GameRoom();
  const human = join(room, 'Один');
  room.toggleReady(human.id);
  assert.equal(room.phase, 'lobby');
  const first = room.addBot(human.id);
  const second = room.addBot(human.id);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(human.ready, false);
  assert.equal(first.player.ready, true);
  assert.equal(second.player.ready, true);
  assert.equal(room.players.size, 3);
  assert.deepEqual(room.getState(human.id).players.map((player) => player.isBot), [false, true, true]);
  room.toggleReady(human.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.activePlayers().length, 3);
  assert.ok(room.activePlayers().every((player) => player.hand.length >= 7));
  assert.equal(room.addBot(human.id).ok, false);
});

test('боты занимают места в общем лимите и удаляются из лобби', () => {
  const room = new GameRoom();
  const human = join(room, 'Хозяин');
  const bots = Array.from({ length: 9 }, () => room.addBot(human.id).player);
  assert.equal(room.players.size, 10);
  assert.equal(new Set(bots.map((bot) => bot.name)).size, 9);
  assert.equal(room.addBot(human.id).ok, false);
  assert.equal(room.removeBot(human.id, bots[0].id).ok, true);
  assert.equal(room.players.size, 9);
  assert.equal(room.removeBot(human.id, human.id).ok, false);
  assert.equal(room.addBot(human.id).ok, true);
  assert.equal(room.players.size, 10);
});

test('бот играет карту и своевременно объявляет УНО', () => {
  const { room, firstBot, secondBot } = startedBotRoom();
  const played = card('red', 'number', 6);
  firstBot.hand = [played, card('blue', 'number', 1)];
  room.currentPos = 1;
  assert.equal(room.runBotStep(), true);
  assert.equal(firstBot.hand.length, 1);
  assert.equal(firstBot.saidUno, true);
  assert.equal(firstBot.unoVulnerable, false);
  assert.equal(room.currentPlayerId(), secondBot.id);
});

test('бот берёт неподходящую карту и передаёт ход', () => {
  const { room, firstBot, secondBot } = startedBotRoom();
  room.currentPos = 1;
  firstBot.hand = [card('blue', 'number', 1), card('green', 'number', 2)];
  room.drawPile.push(card('blue', 'number', 8));
  room.runBotStep();
  assert.equal(firstBot.hand.length, 3);
  assert.equal(room.currentPlayerId(), secondBot.id);
  assert.equal(room.turnHasDrawn, false);
});

test('бот может сыграть только что взятую подходящую карту', () => {
  const { room, firstBot, secondBot } = startedBotRoom();
  room.currentPos = 1;
  firstBot.hand = [card('blue', 'number', 1), card('green', 'number', 2)];
  const drawn = card('red', 'number', 9);
  room.drawPile.push(drawn);
  room.runBotStep();
  assert.equal(room.currentPlayerId(), firstBot.id);
  assert.equal(room.turnHasDrawn, true);
  room.runBotStep();
  assert.equal(firstBot.hand.some((item) => item.id === drawn.id), false);
  assert.equal(room.currentPlayerId(), secondBot.id);
});

test('бот поддерживает цепочку +2', () => {
  const { room, human, firstBot, secondBot } = startedBotRoom();
  room.stacking = true;
  const first = card('red', 'draw2');
  const second = card('blue', 'draw2');
  human.hand = [first, card('green', 'number', 1)];
  firstBot.hand = [second, card('yellow', 'number', 2)];
  room.callUno(human.id);
  room.playCard(human.id, first.id);
  room.runBotStep();
  assert.equal(room.pendingPenalty.amount, 4);
  assert.equal(room.pendingPenalty.targetId, secondBot.id);
});

test('бот поддерживает цепочку +4 и выбирает цвет', () => {
  const { room, human, firstBot, secondBot } = startedBotRoom();
  room.stacking = true;
  const first = card(null, 'wild4');
  const second = card(null, 'wild4');
  human.hand = [first, card('green', 'number', 1)];
  firstBot.hand = [second, card('yellow', 'number', 2), card('yellow', 'number', 3)];
  room.callUno(human.id);
  room.playCard(human.id, first.id, 'green');
  room.runBotStep();
  assert.equal(room.pendingChallenge.amount, 8);
  assert.equal(room.pendingChallenge.targetId, secondBot.id);
  assert.equal(room.currentColor, 'yellow');
});

test('бот выбирает начальный цвет и готов к следующему раунду', () => {
  const { room, human, firstBot, secondBot } = startedBotRoom();
  firstBot.hand = [card('blue', 'number', 1), card('blue', 'number', 2), card('red', 'number', 3)];
  room.openingColorChooser = firstBot.id;
  room.currentPos = 1;
  room.runBotStep();
  assert.equal(room.openingColorChooser, null);
  assert.equal(room.currentColor, 'blue');
  room.endRound(human);
  assert.equal(firstBot.nextReady, true);
  assert.equal(secondBot.nextReady, true);
  room.toggleNextReady(human.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.round, 2);
});

test('бот ловит человека, забывшего объявить УНО', () => {
  const { room, human, firstBot } = startedBotRoom();
  const played = card('red', 'number', 6);
  human.hand = [played, card('blue', 'number', 1)];
  room.playCard(human.id, played.id);
  assert.equal(human.unoVulnerable, true);
  room.runBotStep();
  assert.equal(human.hand.length, 3);
  assert.equal(human.unoVulnerable, false);
  assert.equal(room.currentPlayerId(), firstBot.id);
});

test('контроллер выполняет ход бота по таймеру', async () => {
  const { room, firstBot, secondBot } = startedBotRoom();
  room.currentPos = 1;
  firstBot.hand = [card('red', 'number', 6), card('blue', 'number', 1)];
  let broadcasts = 0;
  const controller = new BotController(room, () => { broadcasts += 1; }, 1);
  controller.schedule();
  for (let attempt = 0; attempt < 100 && room.currentPlayerId() === firstBot.id; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  controller.stop();
  assert.equal(room.currentPlayerId(), secondBot.id);
  assert.ok(broadcasts >= 1);
});
