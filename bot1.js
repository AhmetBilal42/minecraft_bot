const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { GoalNear, GoalFollow, GoalBlock } = goals;
const { Vec3 } = require('vec3');

const SAVE_FILE = path.join(__dirname, 'progress.json');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const CANDIDATE_CALLS = [
  { version: 'v1beta', model: 'gemini-flash-lite-latest' },
  { version: 'v1beta', model: 'gemini-flash-latest' },
  { version: 'v1beta', model: 'gemini-pro-latest' },
  { version: 'v1beta', model: 'gemma-4-26b-a4b-it' },
];

const ACTIONS = [
  'mine', 'goto', 'explore', 'craft', 'attack', 'eat',
  'follow', 'wait', 'equip', 'drop', 'place', 'sleep',
];

function loadState() {
  try { return JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')); }
  catch {
    return {
      ticks: 0, mined: 0, visits: 0, kills: 0, deaths: 0,
      lastAction: 'explore', history: [],
      goals: { survive: true, progress: true },
    };
  }
}

function saveState(state) {
  try { fs.writeFileSync(SAVE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { console.log('KAYIT_HATA:', e.message); }
}

const state = loadState();
if (!state.history) state.history = [];

const bot = mineflayer.createBot({
  host: process.env.MC_HOST || 'BULUTsmp42.aternos.me',
  port: Number(process.env.MC_PORT || 30804),
  username: process.env.MC_USER || 'AI_BULUT',
  version: process.env.MC_VERSION || '1.21.11',
  auth: 'offline',
});

bot.loadPlugin(pathfinder);

let busy = false;
let lastAiCall = 0;
let activeModel = null;
let lastPos = null;
let stuckCount = 0;
let movements = null;

function buildObservation() {
  const inv = bot.inventory.items().slice(0, 16).map((i) => `${i.name}:${i.count}`);
  const nearbyPlayers = Object.values(bot.players)
    .filter((p) => p.entity && p.username !== bot.username)
    .slice(0, 5)
    .map((p) => ({ name: p.username, dist: Math.round(p.entity.position.distanceTo(bot.entity.position)) }));

  const hostileNames = ['zombie', 'skeleton', 'creeper', 'spider', 'enderman', 'witch', 'drowned'];
  const animalNames = ['cow', 'pig', 'sheep', 'chicken', 'rabbit'];
  let nearestHostile = null, nearestAnimal = null;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity) continue;
    const d = e.position.distanceTo(bot.entity.position);
    if (d > 20) continue;
    const n = e.name || '';
    if (hostileNames.includes(n) && (!nearestHostile || d < nearestHostile.dist))
      nearestHostile = { name: n, dist: Math.round(d) };
    if (animalNames.includes(n) && (!nearestAnimal || d < nearestAnimal.dist))
      nearestAnimal = { name: n, dist: Math.round(d) };
  }

  const invItems = bot.inventory.items().map((i) => i.name);
  const bestPick = ['diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe'].find((n) => invItems.includes(n)) || null;
  const bestSword = ['diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword'].find((n) => invItems.includes(n)) || null;

  return {
    health: Math.round(bot.health ?? 20),
    food: Math.round(bot.food ?? 20),
    pos: bot.entity ? bot.entity.position.floored() : null,
    timeOfDay: bot.time.timeOfDay,
    isDay: bot.time.timeOfDay < 12000,
    inv, bestPick, bestSword,
    nearbyPlayers, nearestHostile, nearestAnimal,
    mined: state.mined, kills: state.kills, deaths: state.deaths,
    stuck: stuckCount >= 2,
    lastDecisions: state.history.slice(-5),
  };
}

async function callGemini(target, prompt) {
  const url =
    `https://generativelanguage.googleapis.com/${target.version}/models/${target.model}:generateContent?key=` +
    encodeURIComponent(GEMINI_API_KEY);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.5, maxOutputTokens: 120 },
    }),
  });

  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

function parseAiJson(raw) {
  let text = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

async function decideActionWithAI(obs) {
  if (!GEMINI_API_KEY) return { action: 'explore' };
  const now = Date.now();
  if (now - lastAiCall < 15000) return { action: 'wait' };
  lastAiCall = now;

  const prompt = [
    'Sen bir Minecraft botunun beynisin.',
    'AMACLARIN (degismez):',
    '  1) HAYATTA KAL: olme, ac kalma, lava/void dusme, gece disarida kalma.',
    '  2) GELIS: daha iyi alet (pickaxe/sword), daha cok kaynak, guvenli us.',
    'YONTEM tamamen sana ait. Gecmis kararlarindan ogren.',
    '',
    'Sadece su eylemlerden birini JSON olarak dondur (tek satir):',
    '  {"action":"mine","block":"<blok>"}',
    '  {"action":"goto","x":<s>,"y":<s>,"z":<s>}',
    '  {"action":"explore"}',
    '  {"action":"craft","item":"<esya>"}',
    '  {"action":"attack","target":"nearest_hostile|nearest_animal"}',
    '  {"action":"eat"}',
    '  {"action":"follow","player":"<isim>"}',
    '  {"action":"wait"}',
    '  {"action":"equip","item":"<esya>"}',
    '  {"action":"drop","item":"<esya>","count":<s>}',
    '  {"action":"place","block":"<blok>"}',
    '  {"action":"sleep"}',
    '',
    'KURALLAR:',
    '- health < 8: kac / ye / wait / guvenli yere goto',
    '- food < 14: nearest_animal avla veya yemek varsa eat',
    '- Gece (isDay=false): torch/craft et, ev yap veya guvenli bekle',
    '- stuck=true: explore et veya farkli blok mine et',
    '- Envanter doluysa: drop veya craft ile birlestir',
    '- Elinde pickaxe yoksa: once craft et',
    '- Ayni sey 3 kez ise yaramadiysa: farkli dene',
    '',
    'SADECE JSON dondur, aciklama yazma.',
    'Durum: ' + JSON.stringify(obs),
  ].join('\n');

  const list = activeModel ? [activeModel, ...CANDIDATE_CALLS] : CANDIDATE_CALLS;

  for (const target of list) {
    try {
      const raw = await callGemini(target, prompt);
      const parsed = parseAiJson(raw);
      if (!parsed || !ACTIONS.includes(parsed.action)) {
        console.log(`AI_GECERSIZ: ${raw.slice(0, 100)}`);
        continue;
      }
      if (!activeModel || activeModel.model !== target.model) {
        activeModel = target;
        console.log(`AI_MODEL_OK: ${target.version}/${target.model}`);
      }
      return parsed;
    } catch (err) {
      if (activeModel && activeModel.model === target.model) activeModel = null;
      console.log(`AI_MODEL_HATA: ${target.version}/${target.model} -> ${err.status || err.message}`);
      continue;
    }
  }
  return { action: 'explore' };
}

function ensureMovements() {
  if (!movements) {
    movements = new Movements(bot);
    movements.canDig = true;
    movements.allow1by1towers = false;
    movements.allowSprinting = true;
  }
  bot.pathfinder.setMovements(movements);
}

async function doMine(cmd) {
  if (!cmd.block) return;
  const id = bot.registry.blocksByName[cmd.block]?.id;
  if (id === undefined) { console.log(`AI_HATA: bilinmeyen blok ${cmd.block}`); return; }
  const block = bot.findBlock({ matching: id, maxDistance: 32 });
  if (!block) { console.log(`AI_BLOK_YOK: ${cmd.block}`); state.visits += 1; return; }
  ensureMovements();
  await bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, 2));
  if (bot.canDigBlock(block)) {
    await bot.dig(block);
    state.mined += 1;
    console.log(`AI_MINE: ${cmd.block}, toplam=${state.mined}`);
  }
}

async function doGoto(cmd) {
  if (cmd.x === undefined) return;
  ensureMovements();
  await bot.pathfinder.goto(new GoalBlock(Math.floor(cmd.x), Math.floor(cmd.y), Math.floor(cmd.z)));
}

async function doExplore() {
  const yaw = bot.entity.yaw + (stuckCount >= 2 ? 1.8 : 1.0);
  await bot.look(yaw, 0, true);
  bot.setControlState('forward', true);
  setTimeout(() => bot.setControlState('forward', false), 1500);
  state.visits += 1;
}

async function doCraft(cmd) {
  if (!cmd.item) return;
  const item = bot.registry.itemsByName[cmd.item];
  if (!item) { console.log(`AI_HATA: bilinmeyen esya ${cmd.item}`); return; }
  try {
    const recipe = bot.recipesFor(item.id, null, 1, null)[0];
    if (recipe) {
      await bot.craft(recipe, 1, null);
      console.log(`AI_CRAFT: ${cmd.item}`);
      return;
    }
    const tableId = bot.registry.blocksByName['crafting_table']?.id;
    const table = tableId !== undefined ? bot.findBlock({ matching: tableId, maxDistance: 16 }) : null;
    if (table) {
      ensureMovements();
      await bot.pathfinder.goto(new GoalNear(table.position.x, table.position.y, table.position.z, 2));
      const recipe2 = bot.recipesFor(item.id, null, 1, table)[0];
      if (recipe2) {
        await bot.craft(recipe2, 1, table);
        console.log(`AI_CRAFT: ${cmd.item} (tezgah)`);
        return;
      }
    }
    console.log(`AI_CRAFT_YOK: ${cmd.item} tarifi yok`);
  } catch (e) {
    console.log(`AI_CRAFT_HATA: ${e.message}`);
  }
}

async function doAttack(cmd) {
  const type = cmd.target || 'nearest_hostile';
  const names = type === 'nearest_hostile'
    ? ['zombie', 'skeleton', 'creeper', 'spider', 'enderman', 'witch', 'drowned']
    : ['cow', 'pig', 'sheep', 'chicken', 'rabbit'];
  let best = null;
  for (const e of Object.values(bot.entities)) {
    if (!e.name || !names.includes(e.name)) continue;
    const d = e.position.distanceTo(bot.entity.position);
    if (d > 16) continue;
    if (!best || d < best.d) best = { e, d };
  }
  if (!best) { console.log(`AI_HEDEF_YOK: ${type}`); return; }
  const target = best.e;
  ensureMovements();
  await bot.pathfinder.goto(new GoalNear(target.position.x, target.position.y, target.position.z, 2));
  for (let i = 0; i < 20; i++) {
    if (!target.isValid) break;
    bot.attack(target);
    await new Promise((r) => setTimeout(r, 600));
  }
  if (!target.isValid) {
    state.kills += 1;
    console.log(`AI_KILL: ${target.name}, toplam=${state.kills}`);
  }
}

async function doEat() {
  const foods = ['cooked_beef', 'cooked_porkchop', 'bread', 'apple', 'carrot', 'cooked_chicken', 'baked_potato'];
  for (const f of foods) {
    const item = bot.inventory.items().find((i) => i.name === f);
    if (item) {
      await bot.equip(item, 'hand');
      await bot.consume();
      console.log(`AI_EAT: ${f}`);
      return;
    }
  }
  console.log('AI_EAT_YOK');
}

async function doFollow(cmd) {
  if (!cmd.player) return;
  const p = bot.players[cmd.player];
  if (!p || !p.entity) { console.log(`AI_OYUNCU_YOK: ${cmd.player}`); return; }
  ensureMovements();
  bot.pathfinder.setGoal(new GoalFollow(p.entity, 3), true);
}

async function doEquip(cmd) {
  if (!cmd.item) return;
  const item = bot.inventory.items().find((i) => i.name === cmd.item);
  if (!item) { console.log(`AI_ESYA_YOK: ${cmd.item}`); return; }
  await bot.equip(item, 'hand');
  console.log(`AI_EQUIP: ${cmd.item}`);
}

async function doDrop(cmd) {
  if (!cmd.item || !cmd.count) return;
  try {
    await bot.toss(cmd.item, null, cmd.count);
    console.log(`AI_DROP: ${cmd.item} x${cmd.count}`);
  } catch (e) { console.log(`AI_DROP_HATA: ${e.message}`); }
}

async function doPlace(cmd) {
  if (!cmd.block) return;
  const item = bot.inventory.items().find((i) => i.name === cmd.block);
  if (!item) { console.log(`AI_PLACE_YOK: ${cmd.block}`); return; }
  try {
    const ref = bot.blockAt(bot.entity.position.offset(1, 0, 0));
    if (!ref) return;
    await bot.equip(item, 'hand');
    await bot.placeBlock(ref, new Vec3(0, 1, 0));
    console.log(`AI_PLACE: ${cmd.block}`);
  } catch (e) { console.log(`AI_PLACE_HATA: ${e.message}`); }
}

async function doSleep() {
  const bedId = bot.registry.blocksByName['bed']?.id;
  if (bedId === undefined) return;
  const bed = bot.findBlock({ matching: bedId, maxDistance: 16 });
  if (!bed) { console.log('AI_YATAK_YOK'); return; }
  try {
    ensureMovements();
    await bot.pathfinder.goto(new GoalNear(bed.position.x, bed.position.y, bed.position.z, 2));
    await bot.sleep(bed);
    console.log('AI_UYUDU');
  } catch (e) { console.log(`AI_UYKU_HATA: ${e.message}`); }
}

async function stepAI() {
  if (busy || !bot.entity) return;
  busy = true;
  try {
    state.ticks += 1;
    const pos = bot.entity.position;
    if (lastPos && pos.distanceTo(lastPos) < 0.35) stuckCount += 1;
    else stuckCount = 0;
    lastPos = pos.clone();

    if (stuckCount >= 2) {
      bot.setControlState('jump', true);
      setTimeout(() => bot.setControlState('jump', false), 450);
    }

    const obs = buildObservation();
    const cmd = await decideActionWithAI(obs);
    state.lastAction = cmd.action;
    state.history.push({ t: Date.now(), cmd, health: obs.health, food: obs.food });
    if (state.history.length > 20) state.history = state.history.slice(-20);

    console.log(`AI_KARAR:`, JSON.stringify(cmd));

    switch (cmd.action) {
      case 'mine':    await doMine(cmd); break;
      case 'goto':    await doGoto(cmd); break;
      case 'explore': await doExplore(); break;
      case 'craft':   await doCraft(cmd); break;
      case 'attack':  await doAttack(cmd); break;
      case 'eat':     await doEat(); break;
      case 'follow':  await doFollow(cmd); break;
      case 'equip':   await doEquip(cmd); break;
      case 'drop':    await doDrop(cmd); break;
      case 'place':   await doPlace(cmd); break;
      case 'sleep':   await doSleep(); break;
      case 'wait':    bot.pathfinder.setGoal(null); break;
      default:        console.log(`AI_BILINMEYEN: ${cmd.action}`);
    }
    saveState(state);
  } catch (err) {
    console.log('AI_HATA:', err && err.message ? err.message : err);
  } finally {
    busy = false;
  }
}

bot.once('spawn', () => {
  console.log('LOG: AI amac odakli modda basladi.', state);
  setInterval(stepAI, 4000);
});

bot.on('death', () => {
  state.deaths += 1;
  saveState(state);
  console.log(`AI_OLUM: toplam=${state.deaths}`);
});

bot.on('kicked', (reason) => console.log('ATILDI:', reason));
bot.on('error', (err) => console.log('HATA:', err && err.message ? err.message : err));
bot.on('end', () => {
  saveState(state);
  console.log('KAPANDI:', state);
});
