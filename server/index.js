import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { GameRoom } from './GameRoom.js';
import { BotController } from './BotController.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: true, credentials: true },
  pingInterval: 20000,
  pingTimeout: 25000,
});
const room = new GameRoom();
const chatTimes = new Map();
const botController = new BotController(room, () => broadcast());

app.disable('x-powered-by');
app.get('/health', (_request, response) => {
  response.json({ ok: true, phase: room.phase, players: room.players.size });
});
app.use('/server', express.static(here, { maxAge: 0 }));
app.use(express.static(join(here, '..', 'public'), { maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.get('*path', (_request, response) => response.sendFile(join(here, '..', 'index.html')));

function broadcast() {
  for (const player of room.players.values()) {
    if (player.connected && player.socketId) {
      io.to(player.socketId).emit('state', room.getState(player.id));
    }
  }
  botController.schedule();
}

function playerId(socket) {
  return socket.data.playerId;
}

function act(socket, callback) {
  const id = playerId(socket);
  if (!id || !room.players.has(id)) {
    socket.emit('actionError', 'Сессия не найдена. Войдите в комнату заново.');
    return;
  }
  const result = callback(id);
  if (result?.ok === false) socket.emit('actionError', result.error);
  broadcast();
}

io.on('connection', (socket) => {
  socket.on('join', (payload = {}) => {
    if (socket.data.playerId && room.players.has(socket.data.playerId)) {
      const player = room.players.get(socket.data.playerId);
      socket.emit('session', { sessionId: player.id, name: player.name });
      broadcast();
      return;
    }
    const result = room.join({
      sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
      name: payload.name,
      socketId: socket.id,
    });
    if (!result.ok) {
      socket.emit('joinError', result.error);
      return;
    }
    socket.data.playerId = result.player.id;
    socket.emit('session', { sessionId: result.player.id, name: result.player.name });
    broadcast();
  });

  socket.on('ready', () => act(socket, (id) => room.toggleReady(id)));
  socket.on('toggleStacking', () => act(socket, (id) => room.toggleStacking(id)));
  socket.on('addBot', () => act(socket, (id) => room.addBot(id)));
  socket.on('removeBot', (payload = {}) => act(socket, (id) => room.removeBot(id, payload.botId)));
  socket.on('playCard', (payload = {}) => act(socket, (id) => room.playCard(id, payload.cardId, payload.color)));
  socket.on('drawCard', () => act(socket, (id) => room.drawCard(id)));
  socket.on('passTurn', () => act(socket, (id) => room.passTurn(id)));
  socket.on('callUno', () => act(socket, (id) => room.callUno(id)));
  socket.on('catchUno', (payload = {}) => act(socket, (id) => room.catchUno(id, payload.targetId)));
  socket.on('drawFourResponse', (payload = {}) => act(socket, (id) => room.resolveDrawFour(id, Boolean(payload.challenge))));
  socket.on('openingColor', (payload = {}) => act(socket, (id) => room.chooseOpeningColor(id, payload.color)));
  socket.on('nextRound', () => act(socket, (id) => room.toggleNextReady(id)));
  socket.on('rematch', () => act(socket, (id) => room.rematch(id)));

  socket.on('chat', (payload = {}) => act(socket, (id) => {
    const now = Date.now();
    if (now - (chatTimes.get(id) || 0) < 700) return { ok: false, error: 'Отправляйте сообщения чуть медленнее.' };
    chatTimes.set(id, now);
    return room.addChat(id, payload.text);
  }));

  socket.on('leave', () => {
    const id = playerId(socket);
    if (!id) return;
    const player = room.players.get(id);
    const canRejoin = room.phase === 'playing' && player?.status === 'active';
    room.leave(id);
    socket.data.playerId = null;
    broadcast();
    socket.emit('left', { canRejoin });
  });

  socket.on('disconnect', () => {
    const id = playerId(socket);
    if (!id) return;
    const player = room.players.get(id);
    if (player?.socketId !== socket.id) return;
    room.disconnect(id);
    chatTimes.delete(id);
    broadcast();
  });
});

const port = Number(process.env.PORT) || 3000;
httpServer.listen(port, '0.0.0.0', () => {
  console.log(`UNO Online запущена: http://localhost:${port}`);
});
