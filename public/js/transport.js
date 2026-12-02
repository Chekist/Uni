const CLIENT_EVENTS = ['connect', 'disconnect', 'session', 'joinError', 'actionError', 'left', 'state'];
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
}

class BaseTransport {
  constructor() {
    this.handlers = new Map();
    this._connected = false;
    this.inviteLink = location.href;
    this.joinTimer = null;
  }

  trackJoin(event) {
    if (event !== 'join') return;
    clearTimeout(this.joinTimer);
    this.joinTimer = setTimeout(() => {
      this.receive('joinError', 'Не удалось подключиться к комнате. Проверьте интернет и нажмите «Войти в комнату» ещё раз.');
    }, 15000);
  }

  get connected() {
    return this._connected;
  }

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(handler);
  }

  receive(event, payload) {
    if (event === 'session' || event === 'state' || event === 'joinError') clearTimeout(this.joinTimer);
    for (const handler of this.handlers.get(event) || []) handler(payload);
  }

  getInviteLink() {
    return this.inviteLink;
  }

  queue(event, payload) {
    if (event === 'join') this.pending = this.pending.filter(([queued]) => queued !== 'join');
    if (this.pending.length >= 100) this.pending.shift();
    this.pending.push([event, payload]);
  }
}

class NodeTransport extends BaseTransport {
  constructor() {
    super();
    this.mode = 'node';
    this.socket = null;
    this.pending = [];
    const invite = new URL(location.href);
    invite.search = '';
    invite.hash = '';
    this.inviteLink = invite.href;
    this.basePath = new URL('.', location.href).pathname;
    this.init();
  }

  async init() {
    try {
      await loadScript(`${this.basePath}socket.io/socket.io.js`);
      this.socket = window.io({
        path: `${this.basePath}socket.io`,
        reconnection: true,
        reconnectionAttempts: Infinity,
      });
      for (const event of CLIENT_EVENTS) {
        this.socket.on(event, (payload) => {
          if (event === 'connect') this._connected = true;
          if (event === 'disconnect') this._connected = false;
          this.receive(event, payload);
        });
      }
      for (const [event, payload] of this.pending.splice(0)) this.socket.emit(event, payload);
    } catch {
      this.receive('joinError', 'Не удалось загрузить сетевой модуль. Обновите страницу.');
    }
  }

  emit(event, payload) {
    this.trackJoin(event);
    if (this.socket) this.socket.emit(event, payload);
    else this.queue(event, payload);
  }
}

class P2PTransport extends BaseTransport {
  constructor() {
    super();
    this.mode = 'p2p';
    this.peer = null;
    this.room = null;
    this.GameRoom = null;
    this.BotController = null;
    this.botController = null;
    this.isHost = false;
    this.hostConnection = null;
    this.localConnection = null;
    this.connections = new Map();
    this.chatTimes = new Map();
    this.pending = [];
    this.reconnectTimer = null;
    this.everConnected = false;
    this.closed = false;
    this.roomCode = this.resolveRoomCode();
    this.hostId = `uno-v1-${this.pathHash()}-${this.roomCode.toLowerCase()}`;
    this.inviteLink = location.href;
    this.init();
  }

  resolveRoomCode() {
    const url = new URL(location.href);
    let code = (url.searchParams.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
    if (code.length < 4) {
      const values = new Uint8Array(6);
      crypto.getRandomValues(values);
      code = [...values].map((value) => ROOM_ALPHABET[value % ROOM_ALPHABET.length]).join('');
      url.searchParams.set('room', code);
      history.replaceState(null, '', url);
    }
    return code;
  }

  pathHash() {
    let hash = 2166136261;
    for (const character of location.pathname) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  async init() {
    try {
      if (!window.Peer) throw new Error('PeerJS не загружен');
      const [{ GameRoom }, { BotController }] = await Promise.all([
        import('../server/GameRoom.js'),
        import('../server/BotController.js'),
      ]);
      this.GameRoom = GameRoom;
      this.BotController = BotController;
      this.startHost();
    } catch {
      this.receive('joinError', 'Не удалось запустить P2P-режим. Обновите страницу.');
    }
  }

  startHost() {
    this.isHost = true;
    this.room = new this.GameRoom();
    this.botController = new this.BotController(this.room, () => this.broadcast());
    this.localConnection = {
      peer: 'host-local',
      playerId: null,
      send: (message) => queueMicrotask(() => this.receive(message.event, message.payload)),
    };
    this.connections.set('host-local', this.localConnection);
    const peer = new window.Peer(this.hostId, { debug: 0 });
    this.peer = peer;
    let opened = false;
    peer.on('open', () => {
      opened = true;
      this._connected = true;
      this.everConnected = true;
      this.receive('connect');
      this.flushPending();
    });
    peer.on('connection', (connection) => this.acceptConnection(connection));
    peer.on('error', (error) => {
      if (error.type === 'unavailable-id' && !opened) {
        peer.destroy();
        this.botController?.stop();
        this.botController = null;
        this.connections.clear();
        this.room = null;
        this.localConnection = null;
        this.startClient();
        return;
      }
      this.handlePeerError(error);
    });
    peer.on('disconnected', () => {
      if (!peer.destroyed) peer.reconnect();
    });
  }

  startClient() {
    this.isHost = false;
    this._connected = false;
    const peer = new window.Peer({ debug: 0 });
    this.peer = peer;
    peer.on('open', () => this.connectToHost());
    peer.on('error', (error) => this.handlePeerError(error));
    peer.on('disconnected', () => {
      if (!peer.destroyed) peer.reconnect();
    });
  }

  connectToHost() {
    if (this.closed || this.isHost || !this.peer || this.peer.destroyed || this._connected) return;
    if (this.hostConnection && !this.hostConnection.open) this.hostConnection.close();
    const connection = this.peer.connect(this.hostId, { reliable: true, serialization: 'json' });
    this.hostConnection = connection;
    connection.on('open', () => {
      if (this.hostConnection !== connection) return;
      this._connected = true;
      this.everConnected = true;
      this.receive('connect');
      this.flushPending();
    });
    connection.on('data', (message) => {
      if (message && typeof message.event === 'string') this.receive(message.event, message.payload);
    });
    connection.on('close', () => this.handleConnectionDrop(connection));
    connection.on('error', () => this.handleConnectionDrop(connection));
  }

  handleConnectionDrop(connection) {
    if (this.hostConnection !== connection) return;
    const wasConnected = this._connected;
    this._connected = false;
    if (wasConnected) this.receive('disconnect');
    this.scheduleReconnect();
  }

  handlePeerError(error) {
    if (error.type === 'peer-unavailable') {
      this.scheduleReconnect();
      return;
    }
    if (!this.everConnected) {
      this.receive('joinError', 'Не удалось соединиться с комнатой. Проверьте интернет и повторите попытку.');
    }
  }

  scheduleReconnect() {
    if (this.closed || this.isHost || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._connected) return;
      if (this.peer?.open) this.connectToHost();
      else if (this.peer && !this.peer.destroyed) {
        try { this.peer.reconnect(); } catch { this.startClient(); }
      } else {
        this.startClient();
      }
    }, 2500);
  }

  flushPending() {
    for (const [event, payload] of this.pending.splice(0)) this.emit(event, payload);
  }

  emit(event, payload) {
    this.trackJoin(event);
    if (!this._connected) {
      this.queue(event, payload);
      return;
    }
    const message = { event, payload };
    if (this.isHost) this.handleHostMessage(this.localConnection, message);
    else if (this.hostConnection?.open) this.hostConnection.send(message);
    else this.queue(event, payload);
  }

  send(connection, event, payload) {
    if (connection) connection.send({ event, payload });
  }


  acceptConnection(connection) {
    connection.playerId = null;
    this.connections.set(connection.peer, connection);
    connection.on('data', (message) => this.handleHostMessage(connection, message));
    let closed = false;
    const handleClose = () => {
      if (closed) return;
      closed = true;
      if (this.connections.get(connection.peer) !== connection) return;
      this.connections.delete(connection.peer);
      const id = connection.playerId;
      if (id && this.room.players.get(id)?.socketId === connection.peer) {
        this.room.disconnect(id);
        this.chatTimes.delete(id);
      }
      this.broadcast();
    };
    connection.on('close', handleClose);
    connection.on('error', handleClose);
  }

  handleHostMessage(connection, message) {
    if (!this.room || !connection || !message || typeof message.event !== 'string') return;
    const { event, payload = {} } = message;
    if (event === 'join') {
      if (connection.playerId && this.room.players.has(connection.playerId)) {
        const player = this.room.players.get(connection.playerId);
        this.send(connection, 'session', { sessionId: player.id, name: player.name });
        this.broadcast();
        return;
      }
      const result = this.room.join({
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
        name: payload.name,
        socketId: connection.peer,
      });
      if (!result.ok) {
        this.send(connection, 'joinError', result.error);
        return;
      }
      connection.playerId = result.player.id;
      this.send(connection, 'session', { sessionId: result.player.id, name: result.player.name });
      this.broadcast();
      return;
    }

    const id = connection.playerId;
    if (!id || !this.room.players.has(id)) {
      this.send(connection, 'actionError', 'Сессия не найдена. Войдите в комнату заново.');
      return;
    }
    if (event === 'leave') {
      const player = this.room.players.get(id);
      const canRejoin = this.room.phase === 'playing' && player?.status === 'active';
      this.room.leave(id);
      connection.playerId = null;
      this.broadcast();
      this.send(connection, 'left', { canRejoin });
      return;
    }

    let result;
    if (event === 'chat') {
      const now = Date.now();
      if (now - (this.chatTimes.get(id) || 0) < 700) {
        result = { ok: false, error: 'Отправляйте сообщения чуть медленнее.' };
      } else {
        this.chatTimes.set(id, now);
        result = this.room.addChat(id, payload.text);
      }
    } else {
      const actions = {
        ready: () => this.room.toggleReady(id),
        toggleStacking: () => this.room.toggleStacking(id),
        addBot: () => this.room.addBot(id),
        removeBot: () => this.room.removeBot(id, payload.botId),
        playCard: () => this.room.playCard(id, payload.cardId, payload.color),
        drawCard: () => this.room.drawCard(id),
        passTurn: () => this.room.passTurn(id),
        callUno: () => this.room.callUno(id),
        catchUno: () => this.room.catchUno(id, payload.targetId),
        drawFourResponse: () => this.room.resolveDrawFour(id, Boolean(payload.challenge)),
        openingColor: () => this.room.chooseOpeningColor(id, payload.color),
        nextRound: () => this.room.toggleNextReady(id),
        rematch: () => this.room.rematch(id),
      };
      if (!actions[event]) {
        this.send(connection, 'actionError', 'Неизвестное действие.');
        return;
      }
      result = actions[event]();
    }
    if (result?.ok === false) this.send(connection, 'actionError', result.error);
    this.broadcast();
  }

  broadcast() {
    if (!this.room) return;
    for (const player of this.room.players.values()) {
      if (!player.connected || !player.socketId) continue;
      const connection = this.connections.get(player.socketId);
      if (!connection || (connection !== this.localConnection && !connection.open)) continue;
      try {
        this.send(connection, 'state', this.room.getState(player.id));
      } catch {
        // Канал закроется и игрок будет обработан обработчиком отключения.
      }
    }
    this.botController?.schedule();
  }
}

export function createConnection() {
  const forceP2P = new URLSearchParams(location.search).get('p2p') === '1';
  const githubPages = window.UNO_P2P === true || location.hostname.endsWith('.github.io') || location.protocol === 'file:';
  return forceP2P || githubPages ? new P2PTransport() : new NodeTransport();
}
