import { randomInt, randomUUID } from './random.js';
import {
  COLORS, MIN_PLAYERS, MAX_PLAYERS, TARGET_SCORE,
  createDeck, shuffle, cardPoints, canPlay, nextColor,
} from './deck.js';

const AVATARS = ['coral', 'gold', 'mint', 'sky', 'violet', 'lime', 'rose', 'cyan', 'orange', 'blue'];
const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (error) => ({ ok: false, error });

export class GameRoom {
  constructor() {
    this.players = new Map();
    this.botSerial = 0;
    this.phase = 'lobby';
    this.stacking = false;
    this.round = 0;
    this.turnOrder = [];
    this.currentPos = 0;
    this.direction = 1;
    this.drawPile = [];
    this.discardPile = [];
    this.currentColor = null;
    this.turnHasDrawn = false;
    this.drawnCardId = null;
    this.pendingChallenge = null;
    this.pendingPenalty = null;
    this.openingColorChooser = null;
    this.roundWinnerId = null;
    this.matchWinnerId = null;
    this.lastRoundPoints = 0;
    this.lastChallenge = null;
    this.logs = [];
    this.chat = [];
    this.addLog('Комната создана. Соберите от 3 до 10 игроков.');
  }

  addLog(text) {
    this.logs.push({ id: randomUUID(), text, at: Date.now() });
    if (this.logs.length > 60) this.logs.shift();
  }

  activePlayers() {
    return this.turnOrder.map((id) => this.players.get(id)).filter(Boolean);
  }

  currentPlayer() {
    return this.players.get(this.currentPlayerId());
  }

  currentPlayerId() {
    return this.turnOrder[this.currentPos] || null;
  }

  nextPosition(from = this.currentPos, steps = 1) {
    const count = this.turnOrder.length;
    return ((from + this.direction * steps) % count + count) % count;
  }

  join({ sessionId, name, socketId }) {
    if (sessionId && this.players.has(sessionId)) {
      const player = this.players.get(sessionId);
      player.socketId = socketId;
      player.connected = true;
      this.addLog(`${player.name} снова за столом.`);
      return ok({ player, reconnected: true });
    }

    const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
    if (cleanName.length < 2 || cleanName.length > 18) {
      return fail('Введите имя длиной от 2 до 18 символов.');
    }
    if ([...this.players.values()].some((p) => p.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase())) {
      return fail('Это имя уже занято. Добавьте цифру или выберите другое.');
    }
    if (this.players.size >= MAX_PLAYERS) return fail('Комната заполнена: максимум 10 участников.');

    const id = randomUUID();
    const player = {
      id, sessionId: id, socketId, name: cleanName,
      avatar: AVATARS[this.players.size % AVATARS.length],
      connected: true, status: this.phase === 'lobby' ? 'active' : 'waiting',
      ready: false, nextReady: false, hand: [], score: 0,
      saidUno: false, unoVulnerable: false,
    };
    this.players.set(id, player);
    this.addLog(player.status === 'waiting'
      ? `${player.name} в очереди на следующий раунд.`
      : `${player.name} присоединился к столу.`);
    return ok({ player, reconnected: false });
  }

  resetHumanReadiness() {
    for (const participant of this.players.values()) {
      if (participant.status === 'active' && !participant.isBot) participant.ready = false;
    }
  }

  addBot(playerId) {
    const requester = this.players.get(playerId);
    if (!requester || requester.isBot || this.phase !== 'lobby' || requester.status !== 'active') {
      return fail('Добавить бота можно только в лобби.');
    }
    if (this.players.size >= MAX_PLAYERS) return fail('Комната заполнена: максимум 10 участников.');
    let name;
    do {
      this.botSerial += 1;
      name = `Бот ${this.botSerial}`;
    } while ([...this.players.values()].some((player) => player.name.toLocaleLowerCase() === name.toLocaleLowerCase()));

    const id = randomUUID();
    const bot = {
      id, sessionId: id, socketId: null, name, isBot: true,
      avatar: AVATARS[this.players.size % AVATARS.length],
      connected: true, status: 'active', ready: true, nextReady: false,
      hand: [], score: 0, saidUno: false, unoVulnerable: false,
    };
    this.players.set(id, bot);
    this.resetHumanReadiness();
    this.addLog(`${name} добавлен за стол. Готовность игроков сброшена.`);
    return ok({ player: bot });
  }

  removeBot(playerId, botId) {
    const requester = this.players.get(playerId);
    const bot = this.players.get(botId);
    if (!requester || requester.isBot || this.phase !== 'lobby' || requester.status !== 'active') {
      return fail('Убрать бота можно только в лобби.');
    }
    if (!bot?.isBot) return fail('Этот участник не является ботом.');
    this.players.delete(botId);
    this.resetHumanReadiness();
    this.addLog(`${bot.name} убран со стола. Готовность игроков сброшена.`);
    return ok();
  }

  bestBotColor(player) {
    const counts = new Map(COLORS.map((color) => [color, 0]));
    for (const card of player.hand) {
      if (card.color) counts.set(card.color, counts.get(card.color) + 1);
    }
    const best = Math.max(...counts.values());
    if (!best) return COLORS[randomInt(COLORS.length)];
    return COLORS.find((color) => counts.get(color) === best);
  }

  botCardScore(player, card) {
    const colorCount = card.color ? player.hand.filter((item) => item.color === card.color).length : 0;
    const actionScore = { wild4: 0, wild: 1, number: 2, reverse: 5, skip: 6, draw2: 7 }[card.type] || 0;
    return actionScore * 10 + colorCount + (card.type === 'number' ? card.value / 100 : 0);
  }

  playBotCard(player, card) {
    if (player.hand.length === 2 && !player.saidUno) this.callUno(player.id);
    const color = card.color ? null : this.bestBotColor(player);
    return this.playCard(player.id, card.id, color);
  }

  hasBotWork() {
    if (this.phase !== 'playing') return false;
    const bots = this.activePlayers().filter((player) => player.isBot && player.connected);
    if (!bots.length) return false;
    if (this.activePlayers().some((player) => !player.isBot && player.unoVulnerable && player.hand.length === 1)) return true;
    if (this.openingColorChooser) return bots.some((bot) => bot.id === this.openingColorChooser);
    if (this.pendingChallenge) return bots.some((bot) => bot.id === this.pendingChallenge.targetId);
    if (this.pendingPenalty) return bots.some((bot) => bot.id === this.pendingPenalty.targetId);
    return bots.some((bot) => bot.id === this.currentPlayerId());
  }

  runBotStep() {
    if (this.phase !== 'playing') return false;
    const bots = this.activePlayers().filter((player) => player.isBot && player.connected);
    if (!bots.length) return false;

    const vulnerable = this.activePlayers().find((player) => !player.isBot && player.unoVulnerable && player.hand.length === 1);
    if (vulnerable) {
      const catcher = bots.find((bot) => bot.id !== vulnerable.id);
      if (catcher) {
        this.catchUno(catcher.id, vulnerable.id);
        return true;
      }
    }

    if (this.openingColorChooser) {
      const chooser = this.players.get(this.openingColorChooser);
      if (!chooser?.isBot) return false;
      this.chooseOpeningColor(chooser.id, this.bestBotColor(chooser));
      return true;
    }

    if (this.pendingChallenge) {
      const target = this.players.get(this.pendingChallenge.targetId);
      if (!target?.isBot) return false;
      const wildFour = this.stacking ? target.hand.find((card) => card.type === 'wild4') : null;
      if (wildFour) this.playBotCard(target, wildFour);
      else this.resolveDrawFour(target.id, randomInt(100) < 20);
      return true;
    }

    if (this.pendingPenalty) {
      const target = this.players.get(this.pendingPenalty.targetId);
      if (!target?.isBot) return false;
      const drawTwo = this.stacking ? target.hand.find((card) => card.type === 'draw2') : null;
      if (drawTwo) this.playBotCard(target, drawTwo);
      else this.drawCard(target.id);
      return true;
    }

    const current = this.currentPlayer();
    if (!current?.isBot || !current.connected) return false;
    const playableIds = this.getState(current.id).playableCardIds;
    if (!playableIds.length) {
      if (this.turnHasDrawn) this.passTurn(current.id);
      else this.drawCard(current.id);
      return true;
    }
    const playable = current.hand.filter((card) => playableIds.includes(card.id));
    playable.sort((a, b) => this.botCardScore(current, b) - this.botCardScore(current, a));
    this.playBotCard(current, playable[0]);
    return true;
  }

  disconnect(playerId) {
    const player = this.players.get(playerId);
    if (!player) return;
    if (player.status === 'waiting' || this.phase === 'lobby' || this.phase === 'roundOver' || this.phase === 'matchOver') {
      this.players.delete(playerId);
      this.addLog(`${player.name} вышел из комнаты.`);
      return;
    }
    player.connected = false;
    player.socketId = null;
    this.addLog(`${player.name} отключился. Ход будет выполнен автоматически.`);
    this.autoPlayDisconnected();
  }

  leave(playerId) {
    const player = this.players.get(playerId);
    if (!player) return;
    if (this.phase === 'playing' && player.status === 'active') {
      this.disconnect(playerId);
      return;
    }
    this.players.delete(playerId);
    this.addLog(`${player.name} покинул стол.`);
  }

  toggleReady(playerId) {
    const player = this.players.get(playerId);
    if (!player || this.phase !== 'lobby' || player.status !== 'active') return fail('Сейчас нельзя изменить готовность.');
    player.ready = !player.ready;
    this.addLog(`${player.name}: ${player.ready ? 'готов' : 'ещё не готов'}.`);
    const active = [...this.players.values()].filter((p) => p.status === 'active' && p.connected);
    if (active.length >= MIN_PLAYERS && active.length === [...this.players.values()].filter((p) => p.status === 'active').length && active.every((p) => p.ready)) {
      this.startMatch();
    }
    return ok();
  }

  toggleStacking(playerId) {
    const player = this.players.get(playerId);
    if (!player || this.phase !== 'lobby' || player.status !== 'active') {
      return fail('Изменить правило можно только в лобби.');
    }
    this.stacking = !this.stacking;
    this.resetHumanReadiness();
    this.addLog(`${player.name} ${this.stacking ? 'включил' : 'выключил'} складывание +2 и +4. Готовность игроков сброшена.`);
    return ok({ stacking: this.stacking });
  }

  startMatch() {
    for (const player of this.players.values()) {
      player.score = 0;
      player.nextReady = false;
    }
    this.round = 0;
    this.matchWinnerId = null;
    return this.startRound();
  }

  startRound() {
    for (const [id, player] of this.players) {
      if (!player.connected) {
        this.players.delete(id);
        continue;
      }
      if (player.status === 'waiting') player.status = 'active';
      player.ready = false;
      player.nextReady = false;
      player.hand = [];
      player.saidUno = false;
      player.unoVulnerable = false;
    }
    this.turnOrder = [...this.players.values()].filter((p) => p.status === 'active').map((p) => p.id);
    if (this.turnOrder.length < MIN_PLAYERS) return fail('Для начала нужно минимум 3 игрока.');

    this.phase = 'playing';
    this.round += 1;
    this.direction = 1;
    this.drawPile = shuffle(createDeck());
    this.discardPile = [];
    this.currentColor = null;
    this.turnHasDrawn = false;
    this.drawnCardId = null;
    this.pendingChallenge = null;
    this.pendingPenalty = null;
    this.openingColorChooser = null;
    this.roundWinnerId = null;
    this.lastChallenge = null;
    this.lastRoundPoints = 0;

    for (const player of this.activePlayers()) player.hand = this.drawCards(7);

    const dealerPos = (this.round - 1) % this.turnOrder.length;
    const firstPos = this.nextPosition(dealerPos);
    let opening;
    do {
      if (opening) {
        this.drawPile.unshift(opening);
        shuffle(this.drawPile);
      }
      opening = this.drawPile.pop();
    } while (opening?.type === 'wild4');
    if (!opening) return fail('Не удалось сформировать колоду.');
    this.discardPile.push(opening);
    this.currentColor = opening.color;
    this.currentPos = firstPos;
    this.addLog(`Раунд ${this.round}. Раздано по 7 карт.`);

    if (opening.type === 'wild') {
      this.openingColorChooser = this.currentPlayerId();
      this.addLog(`${this.currentPlayer().name} выбирает начальный цвет.`);
    } else if (opening.type === 'reverse') {
      this.direction = -1;
      this.currentPos = dealerPos;
      this.addLog('Стартовая «Реверс»: направление изменено, ходит раздающий.');
    } else if (opening.type === 'skip') {
      this.addLog(`${this.currentPlayer().name} пропускает первый ход.`);
      this.currentPos = this.nextPosition(firstPos);
    } else if (opening.type === 'draw2') {
      const first = this.currentPlayer();
      first.hand.push(...this.drawCards(2));
      this.addLog(`${first.name} берёт 2 карты и пропускает первый ход.`);
      this.currentPos = this.nextPosition(firstPos);
    }
    this.autoPlayDisconnected();
    return ok();
  }

  chooseOpeningColor(playerId, color) {
    if (this.phase !== 'playing' || this.openingColorChooser !== playerId) return fail('Сейчас вы не выбираете цвет.');
    if (!COLORS.includes(color)) return fail('Неизвестный цвет.');
    this.currentColor = color;
    this.openingColorChooser = null;
    this.addLog(`${this.currentPlayer().name} выбрал начальный цвет.`);
    return ok();
  }

  clearUnoWindow() {
    for (const player of this.players.values()) player.unoVulnerable = false;
  }

  playCard(playerId, cardId, chosenColor = null) {
    const player = this.players.get(playerId);
    if (this.phase !== 'playing' || this.currentPlayerId() !== playerId) return fail('Сейчас не ваш ход.');
    if (this.openingColorChooser) return fail('Дождитесь завершения текущего действия.');
    const stackingFour = this.stacking && this.pendingChallenge?.targetId === playerId;
    const stackingTwo = this.stacking && this.pendingPenalty?.targetId === playerId;
    if ((this.pendingChallenge && !stackingFour) || (this.pendingPenalty && !stackingTwo)) {
      return fail('Дождитесь завершения текущего действия.');
    }
    const card = player?.hand.find((item) => item.id === cardId);
    if (!card) return fail('Этой карты нет в вашей руке.');
    if (this.turnHasDrawn && card.id !== this.drawnCardId) return fail('После взятия можно сыграть только взятую карту.');
    if (stackingFour && card.type !== 'wild4') return fail('На цепочку +4 можно ответить только картой +4.');
    if (stackingTwo && card.type !== 'draw2') return fail('На цепочку +2 можно ответить только картой +2.');
    const topCard = this.discardPile.at(-1);
    if (!stackingFour && !stackingTwo && !canPlay(card, topCard, this.currentColor)) {
      return fail('Карта не подходит по цвету, числу или символу.');
    }
    if ((card.type === 'wild' || card.type === 'wild4') && !COLORS.includes(chosenColor)) {
      return fail('Выберите цвет для чёрной карты.');
    }

    this.clearUnoWindow();
    const previousColor = this.currentColor;
    const hadMatchingColor = player.hand.some((item) => item.color === previousColor);
    const calledUno = player.saidUno;
    player.hand = player.hand.filter((item) => item.id !== card.id);
    player.saidUno = false;
    player.unoVulnerable = false;
    this.discardPile.push(card);
    this.currentColor = card.color || chosenColor;
    this.turnHasDrawn = false;
    this.drawnCardId = null;
    this.addLog(`${player.name} сыграл карту${card.color ? '' : ' и выбрал цвет'}.`);

    if (player.hand.length === 1) {
      if (calledUno) {
        player.saidUno = true;
        this.addLog(`${player.name} кричит: «УНО!»`);
      } else {
        player.unoVulnerable = true;
        this.addLog(`${player.name} остался с одной картой. Он не забыл сказать «УНО»?`);
      }
    }

    if (card.type === 'wild4') {
      const previous = stackingFour ? this.pendingChallenge : null;
      const finishers = [...(previous?.finishers || [])];
      if (player.hand.length === 0) finishers.push(playerId);
      const targetId = this.turnOrder[this.nextPosition()];
      const amount = (previous?.amount || 0) + 4;
      this.pendingChallenge = {
        attackerId: playerId, targetId, previousColor, hadMatchingColor,
        amount, finishers, final: finishers.length > 0,
      };
      this.pendingPenalty = null;
      this.currentPos = this.turnOrder.indexOf(targetId);
      this.addLog(amount > 4
        ? `Цепочка +4 выросла до ${amount}. ${this.players.get(targetId).name} может ответить +4, принять штраф или оспорить последнюю карту.`
        : `${this.players.get(targetId).name} может принять +4 или оспорить карту.`);
      this.autoPlayDisconnected();
      return ok();
    }

    if (card.type === 'draw2' && this.stacking) {
      const previous = stackingTwo ? this.pendingPenalty : null;
      const finishers = [...(previous?.finishers || [])];
      if (player.hand.length === 0) finishers.push(playerId);
      const targetId = this.turnOrder[this.nextPosition()];
      const amount = (previous?.amount || 0) + 2;
      this.pendingPenalty = { type: 'draw2', attackerId: playerId, targetId, amount, finishers };
      this.currentPos = this.turnOrder.indexOf(targetId);
      this.addLog(amount > 2
        ? `Цепочка +2 выросла до ${amount}. ${this.players.get(targetId).name} отвечает +2 или берёт карты.`
        : `${this.players.get(targetId).name} может ответить +2 или взять 2 карты.`);
      this.autoPlayDisconnected();
      return ok();
    }

    if (player.hand.length === 0) {
      if (card.type === 'draw2') {
        const target = this.players.get(this.turnOrder[this.nextPosition()]);
        target.hand.push(...this.drawCards(2));
        this.addLog(`${target.name} берёт 2 карты перед подсчётом очков.`);
      }
      return this.endRound(player);
    }

    if (card.type === 'reverse') {
      this.direction *= -1;
      this.addLog('Направление хода изменилось.');
      this.advance(1);
    } else if (card.type === 'skip') {
      const skipped = this.players.get(this.turnOrder[this.nextPosition()]);
      this.addLog(`${skipped.name} пропускает ход.`);
      this.advance(2);
    } else if (card.type === 'draw2') {
      const target = this.players.get(this.turnOrder[this.nextPosition()]);
      target.hand.push(...this.drawCards(2));
      this.addLog(`${target.name} берёт 2 карты и пропускает ход.`);
      this.advance(2);
    } else {
      this.advance(1);
    }
    return ok();
  }

  resolveDrawFour(playerId, challenge) {
    const pending = this.pendingChallenge;
    if (this.phase !== 'playing' || !pending || pending.targetId !== playerId) {
      return fail('Сейчас нет карты +4, на которую нужно ответить.');
    }
    const attacker = this.players.get(pending.attackerId);
    const target = this.players.get(pending.targetId);
    if (!attacker || !target) return fail('Игрок больше не за столом.');
    const amount = pending.amount || 4;
    const finishers = [...(pending.finishers || (pending.final ? [attacker.id] : []))];

    this.clearUnoWindow();
    this.pendingChallenge = null;
    if (!challenge) {
      target.hand.push(...this.drawCards(amount));
      this.addLog(`${target.name} принимает штраф: +${amount} и пропуск хода.`);
      if (finishers.length) return this.endRound(this.players.get(finishers[0]));
      this.currentPos = this.turnOrder.indexOf(target.id);
      this.advance(1);
      return ok();
    }

    const illegal = pending.hadMatchingColor;
    this.lastChallenge = {
      targetId: target.id,
      attackerId: attacker.id,
      attackerName: attacker.name,
      hand: attacker.hand.map((card) => ({ ...card })),
      illegal,
      amount,
      penalty: illegal ? 4 : amount + 2,
    };
    if (illegal) {
      attacker.hand.push(...this.drawCards(4));
      this.addLog(`Оспаривание успешно: у ${attacker.name} был нужный цвет. Он берёт 4 карты.`);
      if (finishers.at(-1) === attacker.id) finishers.pop();
      if (finishers.length) return this.endRound(this.players.get(finishers[0]));
      this.currentPos = this.turnOrder.indexOf(target.id);
      this.turnHasDrawn = false;
      this.drawnCardId = null;
      this.autoPlayDisconnected();
      return ok({ illegal: true });
    }

    target.hand.push(...this.drawCards(amount + 2));
    this.addLog(`Оспаривание не удалось: ${target.name} берёт ${amount + 2} карт и пропускает ход.`);
    if (finishers.length) return this.endRound(this.players.get(finishers[0]));
    this.currentPos = this.turnOrder.indexOf(target.id);
    this.advance(1);
    return ok({ illegal: false });
  }

  drawCard(playerId) {
    const player = this.players.get(playerId);
    if (this.phase !== 'playing' || this.currentPlayerId() !== playerId) return fail('Сейчас не ваш ход.');
    if (this.pendingPenalty) {
      const pending = this.pendingPenalty;
      if (pending.targetId !== playerId) return fail('Штраф предназначен другому игроку.');
      this.clearUnoWindow();
      this.pendingPenalty = null;
      player.hand.push(...this.drawCards(pending.amount));
      player.saidUno = false;
      this.addLog(`${player.name} принимает штраф +${pending.amount} по цепочке +2 и пропускает ход.`);
      if (pending.finishers.length) return this.endRound(this.players.get(pending.finishers[0]));
      this.advance(1);
      return ok({ penalty: pending.amount });
    }
    if (this.pendingChallenge || this.openingColorChooser) return fail('Дождитесь завершения текущего действия.');
    if (this.turnHasDrawn) return fail('Вы уже брали карту. Сыграйте её или завершите ход.');
    this.clearUnoWindow();
    player.saidUno = false;
    const [card] = this.drawCards(1);
    if (!card) {
      this.addLog('Свободных карт нет, ход передан дальше.');
      this.advance(1);
      return ok();
    }
    player.hand.push(card);
    this.turnHasDrawn = true;
    this.drawnCardId = card.id;
    this.addLog(`${player.name} берёт карту из колоды.`);
    if (!canPlay(card, this.discardPile.at(-1), this.currentColor)) {
      this.addLog('Взятая карта не подходит, ход передан дальше.');
      this.advance(1);
    }
    return ok({ card });
  }

  passTurn(playerId) {
    if (this.phase !== 'playing' || this.currentPlayerId() !== playerId || !this.turnHasDrawn) {
      return fail('Завершить ход можно после взятия карты.');
    }
    this.addLog(`${this.currentPlayer().name} завершает ход.`);
    this.advance(1);
    return ok();
  }

  callUno(playerId) {
    const player = this.players.get(playerId);
    if (!player || this.phase !== 'playing') return fail('Сейчас нельзя объявить УНО.');
    const canDeclare = (player.hand.length === 2 && this.currentPlayerId() === playerId)
      || (player.hand.length === 1 && player.unoVulnerable);
    if (!canDeclare) return fail('УНО объявляется при игре предпоследней картой.');
    player.saidUno = true;
    player.unoVulnerable = false;
    this.addLog(`${player.name} кричит: «УНО!»`);
    return ok();
  }

  catchUno(playerId, targetId) {
    const player = this.players.get(playerId);
    const target = this.players.get(targetId);
    if (!player || !target || playerId === targetId) return fail('Нельзя поймать этого игрока.');
    if (this.phase !== 'playing' || target.hand.length !== 1 || !target.unoVulnerable) {
      return fail('Слишком поздно: игрок уже объявил УНО или штрафное окно закрыто.');
    }
    target.hand.push(...this.drawCards(2));
    target.unoVulnerable = false;
    target.saidUno = false;
    this.addLog(`${player.name} заметил пропущенное УНО! ${target.name} берёт 2 карты.`);
    return ok();
  }

  drawCards(amount) {
    const drawn = [];
    for (let count = 0; count < amount; count += 1) {
      if (this.drawPile.length === 0 && this.discardPile.length > 1) {
        const top = this.discardPile.pop();
        this.drawPile = shuffle(this.discardPile.splice(0));
        this.discardPile = [top];
        this.addLog('Колода закончилась: сброс перемешан заново.');
      }
      const card = this.drawPile.pop();
      if (!card) break;
      drawn.push(card);
    }
    return drawn;
  }

  advance(steps = 1) {
    if (!this.turnOrder.length) return;
    this.currentPos = this.nextPosition(this.currentPos, steps);
    this.turnHasDrawn = false;
    this.drawnCardId = null;
    this.autoPlayDisconnected();
  }

  autoPlayDisconnected() {
    let guard = 0;
    while (this.phase === 'playing' && guard < MAX_PLAYERS * 3) {
      guard += 1;
      if (this.openingColorChooser) {
        const chooser = this.players.get(this.openingColorChooser);
        if (chooser?.connected) break;
        this.currentColor = nextColor();
        this.openingColorChooser = null;
        this.addLog('Начальный цвет выбран автоматически.');
        continue;
      }
      if (this.pendingChallenge) {
        const target = this.players.get(this.pendingChallenge.targetId);
        if (target?.connected) break;
        this.resolveDrawFour(this.pendingChallenge.targetId, false);
        continue;
      }
      if (this.pendingPenalty) {
        const target = this.players.get(this.pendingPenalty.targetId);
        if (target?.connected) break;
        this.drawCard(this.pendingPenalty.targetId);
        continue;
      }
      const current = this.currentPlayer();
      if (!current || current.connected) break;
      const [card] = this.drawCards(1);
      if (card) current.hand.push(card);
      current.saidUno = false;
      this.addLog(`${current.name} офлайн: автоматическое взятие карты и пропуск хода.`);
      this.currentPos = this.nextPosition();
      this.turnHasDrawn = false;
      this.drawnCardId = null;
    }
  }

  endRound(winner) {
    const points = this.activePlayers()
      .filter((player) => player.id !== winner.id)
      .reduce((sum, player) => sum + player.hand.reduce((handSum, card) => handSum + cardPoints(card), 0), 0);
    winner.score += points;
    this.roundWinnerId = winner.id;
    this.lastRoundPoints = points;
    this.phase = winner.score >= TARGET_SCORE ? 'matchOver' : 'roundOver';
    if (this.phase === 'matchOver') this.matchWinnerId = winner.id;
    this.pendingChallenge = null;
    this.pendingPenalty = null;
    this.openingColorChooser = null;
    this.turnHasDrawn = false;
    this.drawnCardId = null;
    for (const player of this.players.values()) {
      player.nextReady = Boolean(player.isBot);
      player.unoVulnerable = false;
    }
    this.addLog(`${winner.name} выигрывает раунд и получает ${points} очков.`);
    if (this.phase === 'matchOver') this.addLog(`${winner.name} набирает ${winner.score} очков и выигрывает партию!`);
    return ok();
  }

  toggleNextReady(playerId) {
    const player = this.players.get(playerId);
    if (!player || this.phase !== 'roundOver' || player.status !== 'active') {
      return fail('Подтвердить следующий раунд могут только его участники.');
    }
    player.nextReady = !player.nextReady;
    const active = [...this.players.values()].filter((p) => p.status === 'active' && p.connected);
    if (active.length >= MIN_PLAYERS && active.every((p) => p.nextReady)) this.startRound();
    return ok();
  }

  rematch(playerId) {
    if (this.phase !== 'matchOver' || !this.players.has(playerId)) return fail('Реванш станет доступен после завершения партии.');
    for (const [id, player] of this.players) {
      if (!player.connected) this.players.delete(id);
    }
    this.phase = 'lobby';
    this.turnOrder = [];
    this.drawPile = [];
    this.discardPile = [];
    this.currentColor = null;
    this.round = 0;
    this.roundWinnerId = null;
    this.matchWinnerId = null;
    for (const player of this.players.values()) {
      player.status = 'active';
      player.ready = Boolean(player.isBot);
      player.nextReady = false;
      player.score = 0;
      player.hand = [];
    }
    this.addLog('Реванш: все участники снова в лобби. Подтвердите готовность.');
    return ok();
  }

  addChat(playerId, text) {
    const player = this.players.get(playerId);
    const message = String(text || '').trim();
    if (!player || !message) return fail('Пустое сообщение.');
    if (message.length > 160) return fail('Сообщение должно быть короче 160 символов.');
    this.chat.push({ id: randomUUID(), playerId, name: player.name, text: message, at: Date.now() });
    if (this.chat.length > 50) this.chat.shift();
    return ok();
  }

  getState(viewerId) {
    const viewer = this.players.get(viewerId);
    const topCard = this.discardPile.at(-1) || null;
    const stackingFour = this.stacking && this.pendingChallenge?.targetId === viewerId;
    const stackingTwo = this.stacking && this.pendingPenalty?.targetId === viewerId;
    const isCurrent = this.phase === 'playing' && this.currentPlayerId() === viewerId
      && (!this.pendingChallenge || stackingFour) && !this.openingColorChooser;
    const hand = viewer?.status === 'active' ? viewer.hand : [];
    const playableCardIds = isCurrent
      ? hand.filter((card) => {
        if (this.turnHasDrawn && card.id !== this.drawnCardId) return false;
        if (stackingFour) return card.type === 'wild4';
        if (stackingTwo) return card.type === 'draw2';
        if (this.pendingPenalty) return false;
        return canPlay(card, topCard, this.currentColor);
      }).map((card) => card.id)
      : [];
    return {
      phase: this.phase,
      stacking: this.stacking,
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      targetScore: TARGET_SCORE,
      round: this.round,
      youId: viewerId,
      you: viewer ? {
        id: viewer.id, name: viewer.name, status: viewer.status, ready: viewer.ready,
        nextReady: viewer.nextReady, connected: viewer.connected, score: viewer.score,
      } : null,
      players: [...this.players.values()].map((player) => ({
        id: player.id, name: player.name, avatar: player.avatar, connected: player.connected,
        isBot: Boolean(player.isBot), status: player.status, ready: player.ready, nextReady: player.nextReady,
        score: player.score, handCount: player.hand.length, saidUno: player.saidUno,
        unoVulnerable: player.unoVulnerable, isCurrent: this.currentPlayerId() === player.id,
      })),
      hand: hand.map((card) => ({ ...card })),
      topCard,
      currentColor: this.currentColor,
      direction: this.direction,
      drawCount: this.drawPile.length,
      discardCount: this.discardPile.length,
      currentPlayerId: this.currentPlayerId(),
      playableCardIds,
      canDraw: Boolean(isCurrent && !this.turnHasDrawn && !this.pendingChallenge),
      canPass: Boolean(isCurrent && this.turnHasDrawn && !this.pendingPenalty),
      drawnCardId: this.drawnCardId,
      openingColorChooser: this.openingColorChooser,
      pendingChallenge: this.pendingChallenge ? {
        attackerId: this.pendingChallenge.attackerId,
        targetId: this.pendingChallenge.targetId,
        canRespond: this.pendingChallenge.targetId === viewerId,
        amount: this.pendingChallenge.amount || 4,
        canStack: Boolean(stackingFour && hand.some((card) => card.type === 'wild4')),
        final: this.pendingChallenge.final,
      } : null,
      pendingPenalty: this.pendingPenalty ? {
        type: this.pendingPenalty.type,
        attackerId: this.pendingPenalty.attackerId,
        targetId: this.pendingPenalty.targetId,
        canRespond: this.pendingPenalty.targetId === viewerId,
        amount: this.pendingPenalty.amount,
        canStack: Boolean(stackingTwo && hand.some((card) => card.type === 'draw2')),
      } : null,
      lastChallenge: this.lastChallenge?.targetId === viewerId ? this.lastChallenge : null,
      roundWinnerId: this.roundWinnerId,
      matchWinnerId: this.matchWinnerId,
      lastRoundPoints: this.lastRoundPoints,
      logs: this.logs.slice(-35),
      chat: this.chat.slice(-40),
    };
  }
}
