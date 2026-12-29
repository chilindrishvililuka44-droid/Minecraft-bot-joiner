'use strict';

// Bot Joiner (mobile): runs inside the app via @capawesome/capacitor-nodejs.
// Talks to the web UI through the `bridge` message channel instead of HTTP.

const { channel } = require('bridge');
const mineflayer = require('mineflayer');
const mcData = require('minecraft-data');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const logBuf = [];
function log(msg, level = 'info') {
  const e = { t: Date.now(), msg, level };
  logBuf.push(e);
  if (logBuf.length > 500) logBuf.shift();
  try {
    channel.post('log', e);
  } catch (_) {}
}

// A crash must not silently kill the Node side with nothing shown in the app.
process.on('uncaughtException', (e) => log(`Unexpected error: ${(e && e.message) || e}`, 'error'));
process.on('unhandledRejection', (e) => log(`Unexpected error: ${(e && e.message) || e}`, 'error'));

const MAX_BOTS = 100;
const MAX_RECONNECT_ATTEMPTS = 2; // give up on a bot after this many failed joins; bots that got in stay connected

// Release versions mineflayer can speak (1.8 and newer), newest first.
const VERSIONS = mcData.supportedVersions.pc
  .filter((v) => /^(1\.(8|9|1\d|2\d)(\.\d+)?|\d{2}\.\d+(\.\d+)?)$/.test(v))
  .reverse();

const NAMES = [
  'Alex', 'Mason', 'Luna', 'Kai', 'Nova', 'Ryder', 'Zoe', 'Finn', 'Mila', 'Jax',
  'Aria', 'Leo', 'Ivy', 'Milo', 'Ruby', 'Axel', 'Nina', 'Theo', 'Cleo', 'Rex',
  'Skye', 'Owen', 'Maya', 'Gus', 'Tess', 'Hugo', 'Lena', 'Dash', 'Piper', 'Cole',
];

// ---------- state shared with the UI ----------
let run = null; // { cfg, bots: Map(name -> {bot, status}), timers, names, stopping }

const snapshot = () => ({
  running: !!run,
  count: run ? run.cfg.count : 0,
  address: run ? `${run.cfg.host}:${run.cfg.port}` : '',
  bots: run ? [...run.bots].map(([name, b]) => ({ name, status: b.status })) : [],
});
const pushState = () => {
  try {
    channel.post('state', snapshot());
  } catch (_) {}
};

// ---------- bots ----------
// Newer protocol versions (1.20.3+) can send the kick reason as an NBT tag tree
// ({"type":"compound","value":{...}}) instead of plain chat-component JSON; unwrap it first.
function unwrapNbt(node) {
  if (!node || typeof node !== 'object' || !('type' in node) || !('value' in node)) return node;
  const { type, value } = node;
  if (type === 'compound') {
    const out = {};
    for (const k in value) out[k] = unwrapNbt(value[k]);
    return out;
  }
  if (type === 'list') {
    const items = value && value.value;
    // each item is only the inner value of a tag of value.type, not a full {type,value} node - rewrap it first
    return Array.isArray(items) ? items.map((item) => unwrapNbt({ type: value.type, value: item })) : [];
  }
  return value; // string, byte, int, etc.
}

function kickText(reason) {
  try {
    let j = typeof reason === 'string' ? JSON.parse(reason) : reason;
    if (j && typeof j === 'object' && 'type' in j && 'value' in j) j = unwrapNbt(j);
    const f = (c) => {
      if (typeof c === 'string') return c;
      if (!c || typeof c !== 'object') return '';
      const extra = (c.extra || []).map(f).join('');
      if (c.text != null) return c.text + extra;
      if (c.translate != null) return c.translate + extra;
      // some NBT components store a bare string under one unexpected/empty key, with no other fields
      const keys = Object.keys(c);
      if (keys.length === 1 && typeof c[keys[0]] === 'string') return c[keys[0]] + extra;
      return extra;
    };
    return f(j) || JSON.stringify(j);
  } catch (_) {
    return String(reason);
  }
}

function makeName(r, i) {
  if (r.cfg.prefix) return r.cfg.prefix + (i + 1);
  let n;
  do {
    n = NAMES[Math.floor(Math.random() * NAMES.length)] + Math.floor(Math.random() * 1000);
  } while (r.names.has(n)); // longest is 5 letters + 3 digits, under the 16-char limit
  r.names.add(n);
  return n;
}

function startAfk(bot) {
  return setInterval(() => {
    if (!bot.entity) return;
    bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.6, true).catch(() => {});
    bot.setControlState('jump', true);
    setTimeout(() => bot.setControlState('jump', false), 250);
  }, 8000 + Math.random() * 7000);
}

function spawnBot(r, name, attempt = 0) {
  if (r.stopping) return;
  const { cfg } = r;
  const entry = r.bots.get(name) || {};
  entry.status = 'connecting';
  r.bots.set(name, entry);
  pushState();

  let bot;
  try {
    bot = mineflayer.createBot({ host: cfg.host, port: cfg.port, username: name, version: cfg.version, auth: 'offline' });
    bot.loadPlugin(pathfinder);
  } catch (e) {
    log(`Can't start bots: ${e.message}`, 'error');
    if (run === r) stop();
    return;
  }
  entry.bot = bot;
  let afk;

  bot.once('spawn', () => {
    attempt = 0;
    entry.status = 'online';
    log(`${name} joined`, 'ok');
    pushState();
    if (cfg.afk) afk = startAfk(bot);
    bot.pathfinder.setMovements(new Movements(bot));
  });
  bot.on('entitySpawn', (entity) => {
    // Lets a pending #follow latch on the moment that player comes within the server's view distance,
    // instead of failing once just because they weren't nearby yet when the command was issued.
    if (entry.followWaiting && entity.type === 'player' && entity.username === entry.followWaiting) {
      entry.followWaiting = null;
      bot.pathfinder.setGoal(new goals.GoalFollow(entity, 2), true);
      log(`${name} spotted ${entity.username} and is now following.`, 'ok');
    }
  });
  bot.on('goal_reached', () => {
    if (!entry.mineTarget) return;
    const block = bot.blockAt(entry.mineTarget);
    entry.mineTarget = null;
    if (block && block.diggable) {
      bot.dig(block).then(
        () => log(`${name} mined the block.`, 'ok'),
        (e) => log(`${name} couldn't mine it: ${e.message}`, 'warn')
      );
    }
  });
  bot.on('kicked', (reason) => {
    const text = kickText(reason);
    // mineflayer can fire 'kicked' a second time with an empty reason on the same disconnect,
    // so only ever set this true, never let a later empty kick clear it.
    entry.throttled = entry.throttled || /throttl/i.test(text); // server's own IP-reconnect limiter, not a real ban
    log(`${name} was kicked: ${text}`, 'warn');
  });
  bot.on('error', (err) => log(`${name}: ${err.message}`, 'error'));
  bot.on('chat', (username, message) => {
    if (username === bot.username) return; // don't echo what our own bots just said
    // Every online bot hears the same message, so only one of them (the "reporter") logs it,
    // falling over to another online bot if the current reporter drops off.
    const reporter = r.bots.get(r.chatReporter);
    if (!reporter || reporter.status !== 'online') r.chatReporter = name;
    if (r.chatReporter === name) log(`<${username}> ${message}`, 'chat');
  });
  bot.on('end', (reason) => {
    clearInterval(afk);
    if (r.stopping) return;
    log(`${name} disconnected${reason ? ` (${reason})` : ''}`);
    if (!cfg.reconnect || attempt >= MAX_RECONNECT_ATTEMPTS - 1) {
      if (cfg.reconnect) log(`${name} gave up after ${attempt + 1} failed attempts.`, 'warn');
      entry.status = 'offline';
      pushState();
      return checkDone(r);
    }
    entry.status = 'reconnecting';
    pushState();
    // A throttle kick means the server wants a longer gap before it'll accept this IP again;
    // retrying at the normal delay just gets kicked again, so raise the floor to Spigot's default throttle window.
    const base = entry.throttled ? Math.max(cfg.delay, 4500) : cfg.delay;
    entry.throttled = false;
    const wait = Math.min(base * 2 ** attempt, 60000); // backoff, capped at 60s
    r.timers.push(setTimeout(() => spawnBot(r, name, attempt + 1), wait));
  });
}

function checkDone(r) {
  if (run !== r || r.bots.size < r.cfg.count) return;
  if ([...r.bots.values()].every((b) => b.status === 'offline')) {
    log('All bots have disconnected.');
    run = null;
    pushState();
  }
}

function start(cfg) {
  const r = { cfg, bots: new Map(), timers: [], names: new Set(), stopping: false, chatReporter: null };
  run = r;
  log(`Joining ${cfg.host}:${cfg.port} with ${cfg.count} bot${cfg.count > 1 ? 's' : ''}, one every ${cfg.delay} ms`);
  for (let i = 0; i < cfg.count; i++) {
    r.timers.push(setTimeout(() => spawnBot(r, makeName(r, i)), i * cfg.delay));
  }
  pushState();
}

function stop() {
  const r = run;
  if (!r) return;
  r.stopping = true;
  r.timers.forEach(clearTimeout);
  for (const e of r.bots.values()) {
    try {
      if (e.bot) {
        e.bot.quit('Stopped by Bot Joiner');
        // quit() is a graceful TCP close (FIN) that some servers are slow to notice;
        // destroy the raw socket too so the server drops the bot right away.
        e.bot._client.socket.destroy();
      }
    } catch (_) {}
  }
  run = null;
  log('Stopped. All bots disconnected.');
  pushState();
}

function sendChat(message) {
  message = String(message || '').trim().slice(0, 256);
  if (!message || !run) return;
  let sent = 0;
  for (const e of run.bots.values()) {
    if (e.status === 'online' && e.bot) {
      try {
        e.bot.chat(message);
        sent++;
      } catch (_) {}
    }
  }
  log(sent ? `Sent chat as ${sent} bot${sent > 1 ? 's' : ''}: ${message}` : 'No bots online to send chat.', sent ? 'ok' : 'warn');
}

// "#goto x y z", "#follow <player>", "#mine <block>", "#stop"/"#cancel" — Baritone-style pathfinding,
// aimed at one named bot instead of broadcast like regular chat.
function runCommand(botName, message) {
  const entry = run && run.bots.get(botName);
  if (!entry || entry.status !== 'online' || !entry.bot) {
    return log(`No online bot named "${botName || ''}" to run a command on.`, 'warn');
  }
  const bot = entry.bot;
  const [cmd, ...args] = message.slice(1).trim().split(/\s+/);
  switch ((cmd || '').toLowerCase()) {
    case 'goto': {
      const [x, y, z] = args.map(Number);
      if ([x, y, z].some(Number.isNaN)) return log('Usage: #goto x y z', 'warn');
      entry.mineTarget = null;
      entry.followWaiting = null;
      bot.pathfinder.setGoal(new goals.GoalBlock(x, y, z));
      log(`${botName} is heading to ${x} ${y} ${z}.`, 'ok');
      break;
    }
    case 'follow': {
      const player = args.join(' ');
      entry.mineTarget = null;
      const target = bot.players[player] && bot.players[player].entity;
      if (target) {
        entry.followWaiting = null;
        bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
        log(`${botName} is following ${player}.`, 'ok');
      } else {
        // Out of view distance right now — latch on automatically once they come into range (see entitySpawn above).
        entry.followWaiting = player;
        log(`${botName} can't see "${player}" right now; will follow as soon as they're in range.`, 'warn');
      }
      break;
    }
    case 'mine': {
      const blockName = args.join(' ');
      const blockType = bot.registry.blocksByName[blockName];
      if (!blockType) return log(`"${blockName}" isn't a known block name.`, 'warn');
      const block = bot.findBlock({ matching: blockType.id, maxDistance: 64 });
      if (!block) return log(`${botName} can't find any ${blockName} nearby.`, 'warn');
      entry.mineTarget = block.position;
      entry.followWaiting = null;
      bot.pathfinder.setGoal(new goals.GoalGetToBlock(block.position.x, block.position.y, block.position.z));
      log(`${botName} is heading to mine ${blockName}.`, 'ok');
      break;
    }
    case 'stop':
    case 'cancel':
      entry.mineTarget = null;
      entry.followWaiting = null;
      bot.pathfinder.setGoal(null);
      bot.stopDigging();
      log(`${botName} stopped.`);
      break;
    default:
      log(`Unknown command: #${cmd || ''}`, 'warn');
  }
}

// ---------- settings validation ----------
// Returns a settings object, or a string describing what to fix.
function parseCfg(b) {
  let host = String((b && b.host) || '').trim().replace(/^[a-z]+:\/\//i, '');
  let port = parseInt(b && b.port, 10) || 25565;
  const m = host.match(/^(.+):(\d{1,5})$/);
  if (m) {
    host = m[1];
    port = parseInt(m[2], 10);
  }
  if (!host) return 'Enter the server address.';
  if (!(port >= 1 && port <= 65535)) return 'The port must be between 1 and 65535.';
  const count = parseInt(b && b.count, 10);
  if (!(count >= 1 && count <= MAX_BOTS)) return `The bot count must be between 1 and ${MAX_BOTS}.`;
  const delay = Math.max(parseInt(b && b.delay, 10) || 1000, 100);
  const version = b && b.version ? String(b.version) : undefined;
  if (version && !VERSIONS.includes(version)) return `Version ${version} isn't supported.`;
  const prefix = b && b.randomNames ? '' : String((b && b.prefix) || '').trim();
  if (!(b && b.randomNames) && !/^[A-Za-z0-9_]{1,12}$/.test(prefix)) return 'The name prefix can have 1 to 12 letters, numbers or underscores.';
  return { host, port, count, delay, version, prefix, afk: !!(b && b.afk), reconnect: !!(b && b.reconnect) };
}

// ---------- the bridge to the web UI ----------
channel.on('hello', () => {
  // The web side asks for this once its own message listener is attached, to avoid missing the reply.
  channel.post('init', { logs: logBuf, state: snapshot(), versions: VERSIONS, max: MAX_BOTS });
});

channel.on('start', (cfgInput) => {
  if (run) return channel.post('error', { error: 'Bots are already running.' });
  const cfg = parseCfg(cfgInput);
  if (typeof cfg === 'string') return channel.post('error', { error: cfg });
  start(cfg);
});

channel.on('stop', () => stop());
channel.on('chat', (message, botName) => {
  message = String(message || '').trim();
  if (message.startsWith('#')) runCommand(botName, message);
  else sendChat(message);
});

log('Bot Joiner is ready.');
