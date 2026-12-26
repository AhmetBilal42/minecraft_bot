const mineflayer = require('mineflayer');

const bot = mineflayer.createBot({
  host: 'SUNUCU_IP_ADRESIN',
  port: 25565,
  username: 'AI_Yoldas',
  version: false
});

bot.on('spawn', () => {
  bot.chat('Geldim.');
});

bot.on('chat', (username, message) => {
  if (username === bot.username) return;
  if (message === 'gel') {
    const target = bot.players[username]?.entity;
    if (!target) return bot.chat('Seni goremiyorum.');
    bot.setControlState('forward', true);
    bot.lookAt(target.position.offset(0, target.height, 0));
    setTimeout(() => bot.clearControlStates(), 1500);
  }
});
