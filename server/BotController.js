export class BotController {
  constructor(room, broadcast, delay = 850) {
    this.room = room;
    this.broadcast = broadcast;
    this.delay = delay;
    this.timer = null;
  }

  schedule() {
    if (this.timer || !this.room.hasBotWork()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, this.delay);
  }

  run() {
    if (!this.room.runBotStep()) return;
    this.broadcast();
    this.schedule();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
