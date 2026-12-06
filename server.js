// 你画我猜 · 本地游戏服务器（无第三方依赖）
// 启动：node server.js，然后用浏览器打开控制台打印的地址
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ===== 配置 =====
const PORT = Number(process.env.PORT) || 3000;
const ROUND_SECONDS = Number(process.env.ROUND_SECONDS) || 60;
const THEME = process.env.THEME || 'school-items'; // 对应 words/<THEME>.json
const MAX_GUESSES = 3;
const DRAW_SPEED = 400; // AI 画笔和橡皮：画布像素/秒
const GUESSER_POINTS = [5, 4, 3, 2, 1];
const DRAWER_POINTS = 1; // 每有 1 人猜对，画手得分
const BREAK_SECONDS = Number(process.env.BREAK_SECONDS) || 8; // 结算画面停留多久后自动进入下一轮
const READY_SECONDS = Number(process.env.READY_SECONDS) || 5; // AI 画手的开局倒计时
const W = 800, H = 600;

const PLAYERS = [
  { id: 'claude', name: 'Claude', model: 'Claude-Opus-5.5-high', color: '#d97757' },
  { id: 'gpt', name: 'GPT', model: 'GPT-6.2-sol-high', color: '#10a37f' },
  { id: 'deepseek', name: 'DeepSeek', model: 'DeepSeek-4.1-flash-max', color: '#4d6bfe' },
  { id: 'doubao', name: '豆包', model: 'doubao-seed-2.1-pro-medium', color: '#f0a020' },
  { id: 'gemini', name: 'Gemini', model: 'gemini-4-neon-high', color: '#8154d8' },
  { id: 'human', name: '人类', model: '真人玩家', color: '#e84393', human: true },
];
const TOTAL_ROUNDS = Number(process.env.ROUNDS) || PLAYERS.length * 2;

// ===== 路径 =====
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const LOG_DIR = path.join(ROOT, 'logs');
const HOST = '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;
const theme = JSON.parse(fs.readFileSync(path.join(ROOT, 'words', `${THEME}.json`), 'utf8'));
const wordsByName = new Map(theme.words.map(entry => [entry.word, entry]));
fs.mkdirSync(LOG_DIR, { recursive: true });

const playerById = Object.fromEntries(PLAYERS.map(p => [p.id, p]));
const CONFIG = { roundSeconds: ROUND_SECONDS, totalRounds: TOTAL_ROUNDS, maxGuesses: MAX_GUESSES, drawSpeed: DRAW_SPEED, width: W, height: H };

// 每个选手一个固定 token，写进提示词，防止 AI 冒充别人；主持人接口用 host key
const tokenFile = path.join(LOG_DIR, 'tokens.json');
const saved = fs.existsSync(tokenFile) ? JSON.parse(fs.readFileSync(tokenFile, 'utf8')) : {};
const rand = () => crypto.randomBytes(16).toString('hex');
const HOST_KEY = saved.host || rand();
const tokens = saved.players || {};
for (const p of PLAYERS) tokens[p.id] ||= rand();
fs.writeFileSync(tokenFile, JSON.stringify({ host: HOST_KEY, players: tokens }, null, 2));
const playerByToken = Object.fromEntries(Object.entries(tokens).map(([id, t]) => [t, id]));

// ===== 状态 =====
let game = null;      // 整场比赛：总分、已结束的轮次
let round = null;     // 当前轮
let canvasPng = null; // 网页上传的当前画面
let auto = null;      // 自动流程：{ at, action: 'next' | 'start' }
let autoPaused = false;
const waiters = new Set(); // 正在等待开局的 HTTP 请求
const seen = {};      // 选手最后一次调接口的时间

const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
const zeroScores = () => Object.fromEntries(PLAYERS.map(p => [p.id, 0]));
const gameDir = () => path.join(LOG_DIR, game.id);
const roundFile = no => `round-${String(no).padStart(2, '0')}.json`;
const secs = ms => Math.round(ms / 100) / 10;
const shuffle = arr => arr.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(v => v[1]);
const matchOver = () => game.rounds.length >= TOTAL_ROUNDS
  || (round?.phase !== 'drawing' && wordPool().length === 0);

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

// 控制台不打印答案，免得人类选手瞄到
function log(...args) {
  const t = round?.startAt && round.phase === 'drawing' ? `${secs(Date.now() - round.startAt)}s` : '--';
  console.log(`[${t}]`, ...args);
}

function notify() {
  for (const waiter of waiters) waiter.check();
}

function waitForStart(pid, gameId, afterRound, res) {
  const ready = () => game.id !== gameId || matchOver()
    || (round?.phase === 'drawing' && round.no > afterRound);
  if (ready() || res.destroyed) return;
  return new Promise(resolve => {
    const finish = () => {
      waiters.delete(waiter);
      res.off('close', finish);
      resolve();
    };
    const waiter = { pid, check: () => { if (ready()) finish(); } };
    waiters.add(waiter);
    res.once('close', finish);
  });
}

function saveGame() {
  fs.mkdirSync(gameDir(), { recursive: true });
  fs.writeFileSync(path.join(gameDir(), 'game.json'), JSON.stringify(game, null, 2));
}

function saveRound() {
  fs.writeFileSync(path.join(gameDir(), roundFile(round.no)), JSON.stringify(round));
}

// 自动流程：结算 → 倒计时 → 下一轮准备 →（AI 画手）倒计时 → 开局。暂停后只能手动推进
function schedule(action, seconds) {
  auto = autoPaused ? null : { action, at: Date.now() + seconds * 1000 };
}

function runAuto() {
  if (!auto || Date.now() < auto.at) return;
  const { action } = auto;
  auto = null;
  try {
    if (action === 'next') newRound();
    else if (action === 'start') startRound();
  } catch (e) { log(`自动流程跳过：${e.message}`); }
}

function newGame() {
  if (round?.phase === 'drawing') fail('本轮还在进行中，先结束本轮');
  game = { id: stamp(), theme: theme.name, themeId: THEME, createdAt: Date.now(), totals: zeroScores(), rounds: [], usedWords: [] };
  round = null;
  canvasPng = null;
  auto = null;
  saveGame();
  notify();
  log(`新比赛 ${game.id}`);
}

function loadGame() {
  const dirs = fs.readdirSync(LOG_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(path.join(LOG_DIR, d.name, 'game.json')))
    .map(d => d.name).sort();
  if (!dirs.length) return newGame();
  const latest = JSON.parse(fs.readFileSync(path.join(LOG_DIR, dirs.at(-1), 'game.json'), 'utf8'));
  if (latest.themeId !== THEME || latest.theme !== theme.name ||
    PLAYERS.some(p => !Object.hasOwn(latest.totals, p.id))) return newGame();
  game = latest;
  log(`继续比赛 ${game.id}，已完成 ${game.rounds.length} 轮`);
}

// ===== 回合 =====
function roundScores(r = round) {
  const s = zeroScores();
  for (const e of r.events) {
    if (e.type !== 'correct') continue;
    s[e.player] += e.points;
    s[r.drawer] += e.drawerPoints;
  }
  return s;
}

function totalsNow() {
  if (!round || round.phase === 'ended') return { ...game.totals };
  const s = { ...round.totalsBefore };
  for (const [id, v] of Object.entries(roundScores())) s[id] += v;
  return s;
}

function addEvent(e) {
  e.id = round.events.length + 1;
  e.at = Date.now();
  round.events.push(e);
  saveRound();
  return e;
}

function wordPool() {
  const used = new Set(game.usedWords);
  return [...wordsByName.values()].filter(w => !used.has(w.word));
}

function newRound(drawerId) {
  if (round?.phase === 'drawing') fail('本轮还在进行中，先结束本轮');
  if (matchOver()) fail('本场比赛已结束，请先开一场新比赛', 409);
  const no = game.rounds.length + 1;
  const drawer = drawerId || PLAYERS[(no - 1) % PLAYERS.length].id;
  if (!Object.hasOwn(playerById, drawer)) fail(`没有这个选手：${drawer}`);
  const candidates = playerById[drawer].human ? shuffle(wordPool()).slice(0, 3).map(w => w.word) : [];
  if (round?.phase !== 'ready') canvasPng = null; // 重新准备同一轮时，可以保留空白画布
  round = {
    no, totalRounds: TOTAL_ROUNDS, maxGuesses: MAX_GUESSES, theme: theme.name, drawer, candidates, word: null, alias: [],
    phase: 'ready', createdAt: Date.now(), startAt: null, endAt: null, endedAt: null,
    totalsBefore: { ...game.totals }, actions: [], events: [],
    guesses: Object.fromEntries(PLAYERS.filter(p => p.id !== drawer).map(p => [p.id, { count: 0, rank: 0 }])),
  };
  saveRound();
  // AI 画手倒计时后自动开局；真人画手在网页上选词即开局
  if (playerById[drawer].human) auto = null;
  else schedule('start', READY_SECONDS);
  log(`第 ${no} 轮准备，画手 ${drawer}`);
}

function choose(pid, word) {
  if (!playerById[pid].human) fail('AI 画手不选词，开局后由服务器随机分配', 403);
  if (!round || round.phase !== 'ready') fail('只能在开局前选词');
  if (pid !== round.drawer) fail('你不是本轮画手', 403);
  if (!round.candidates.includes(word)) fail('请从候选词里选一个');
  startRound(wordsByName.get(word));
  return { ok: true, word, message: '已开局，开始作画' };
}

function startRound(word) {
  if (!round || round.phase !== 'ready') fail('没有待开始的轮次，先点「新一轮」');
  if (playerById[round.drawer].human) {
    if (!word) fail('请在画布上选一个词，选完自动开始');
  } else {
    const pool = wordPool();
    word = pool[crypto.randomInt(pool.length)];
  }
  round.word = word.word;
  round.alias = word.alias ?? [];
  round.phase = 'drawing';
  round.startAt = Date.now();
  round.endAt = round.startAt + ROUND_SECONDS * 1000;
  auto = null;
  // 领题即记为用过；即使本轮未结算就重启，也不再抽到这个词。
  game.usedWords.push(round.word);
  saveGame();
  addEvent({ type: 'start', player: round.drawer });
  notify();
  log(`第 ${round.no} 轮开始！`);
}

function endRound(reason) {
  if (!round || round.phase !== 'drawing') fail('本轮没有在进行');
  round.phase = 'ended';
  round.endedAt = reason === 'time' ? round.endAt : Date.now();
  const scores = roundScores();
  addEvent({ type: 'end', reason, scores });
  for (const [id, v] of Object.entries(scores)) game.totals[id] += v;
  game.rounds.push({ no: round.no, drawer: round.drawer, word: round.word, file: roundFile(round.no), scores });
  saveRound();
  saveGame();
  if (!matchOver()) schedule('next', BREAK_SECONDS);
  notify();
  log(`第 ${round.no} 轮结束（${reason}），答案「${round.word}」，得分 ${JSON.stringify(scores)}`);
}

// 打码：不让答案出现在发言和错误答案里；画手发言连候选词一起打码
function mask(text, withCandidates) {
  const words = [round.word, ...round.alias, ...(withCandidates ? round.candidates : [])]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  let out = String(text);
  for (const w of words) {
    out = out.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '*'.repeat([...w].length));
  }
  return out;
}

const norm = s => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '').replace(/^(一只|一头|一条|一匹|一个|是)/, '');

function guess(pid, text) {
  if (!round || round.phase !== 'drawing') fail('现在不能猜，本轮没有在进行');
  if (pid === round.drawer) fail('你是画手，不能猜');
  const g = round.guesses[pid];
  if (g.rank) fail('你已经猜对了，本轮不能再猜');
  if (g.count >= MAX_GUESSES) fail('本轮猜测次数已用完');
  text = String(text ?? '').trim().slice(0, 30);
  if (!text) fail('text 不能为空');
  g.count++;
  const left = MAX_GUESSES - g.count;
  if ([round.word, ...round.alias].some(w => norm(w) === norm(text))) {
    g.rank = Object.values(round.guesses).filter(x => x.rank).length + 1;
    const points = GUESSER_POINTS[g.rank - 1] ?? 1;
    addEvent({ type: 'correct', player: pid, text, rank: g.rank, points, drawerPoints: DRAWER_POINTS });
    log(`${pid} 猜对了 ✓ 第 ${g.rank} 名 +${points}`);
    if (Object.values(round.guesses).every(x => x.rank)) endRound('all');
    return { correct: true, rank: g.rank, points, message: `猜对了！第 ${g.rank} 个猜对，+${points} 分` };
  }
  const shown = mask(text);
  addEvent({ type: 'guess', player: pid, text: shown });
  log(`${pid} 猜「${shown}」✗ 剩余 ${left} 次`);
  return { correct: false, guessesLeft: left, message: left ? `不对，还剩 ${left} 次` : '不对，次数用完了' };
}

function say(pid, text) {
  if (!round) fail('还没有开始任何一轮');
  text = String(text ?? '').trim().slice(0, 80);
  if (!text) fail('text 不能为空');
  const shown = mask(text, pid === round.drawer);
  addEvent({ type: 'say', player: pid, text: shown });
  log(`${pid} 💬 ${shown}`);
  return { ok: true };
}

// ===== 画画 =====
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const isHex = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

function cleanPoint(p) {
  if (!Array.isArray(p) || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1])) fail('坐标格式应为 [x, y]');
  return [Math.round(clamp(+p[0], 0, W) * 10) / 10, Math.round(clamp(+p[1], 0, H) * 10) / 10];
}

function cleanAction(a) {
  const tool = a?.tool;
  if (tool === 'undo' || tool === 'clear') return { tool };
  if (tool === 'fill') {
    const color = (a.color ?? '#000000').toLowerCase();
    if (!isHex(color)) fail(`颜色格式应为 #rrggbb：${color}`);
    return { tool, color, at: cleanPoint(a.at) };
  }
  if (tool === 'pen' || tool === 'eraser') {
    if (!Array.isArray(a.points) || !a.points.length) fail('points 不能为空');
    if (a.points.length > 2000) fail('一笔最多 2000 个点');
    const color = tool === 'eraser' ? '#ffffff' : (a.color ?? '#000000').toLowerCase();
    if (!isHex(color)) fail(`颜色格式应为 #rrggbb：${color}`);
    const size = clamp(Math.round(+a.size || (tool === 'eraser' ? 20 : 6)), 1, 40);
    return { tool, color, size, points: a.points.map(cleanPoint) };
  }
  fail(`未知工具：${tool}，可选 pen / eraser / fill / undo / clear`);
}

function actionDuration(action) {
  if (action.tool === 'fill') return 300;
  if (!action.points) return 200; // 撤销、清空
  let distance = 0;
  for (let i = 1; i < action.points.length; i++) {
    const [x, y] = action.points[i], [prevX, prevY] = action.points[i - 1];
    distance += Math.hypot(x - prevX, y - prevY);
  }
  return distance ? Math.max(1, Math.round(distance / DRAW_SPEED * 1000)) : 100;
}

function draw(pid, actions) {
  if (!round || round.phase !== 'drawing') fail(round?.phase === 'ready' ? '还没开局，开局后才能画' : '本轮没有在进行');
  if (pid !== round.drawer) fail('你不是本轮画手');
  if (!Array.isArray(actions) || !actions.length) fail('actions 必须是非空数组');
  const human = playerById[pid].human;
  const cleaned = actions.map(cleanAction);
  const now = Date.now();
  const prevEnd = round.actions.at(-1)?.end ?? round.startAt;
  let next = Math.max(now, prevEnd);
  const added = cleaned.map((act, i) => {
    // AI 的批次接在队尾；真人仍按实际耗时记录，不加播放延迟。
    const start = human ? Math.max(prevEnd, now - Math.min(Math.max(0, +actions[i].duration || 0), ROUND_SECONDS * 1000)) : next;
    const end = human ? now : start + actionDuration(act);
    next = end;
    return { id: round.actions.length + i + 1, ...act, start, end };
  });
  round.actions.push(...added);
  saveRound();
  const res = { ok: true, accepted: added.length, timeLeft: secs(Math.max(0, round.endAt - now)) };
  if (human) res.actions = added;
  else {
    res.finishInSeconds = secs(next - now);
    log(`${pid} 提交 ${added.length} 笔，队列约 ${res.finishInSeconds}s`);
  }
  return res;
}

// ===== 给 AI 看的状态 =====
function stateFor(pid) {
  const now = Date.now();
  const base = {
    you: pid, gameId: game.id, matchOver: matchOver(),
    totalRounds: TOTAL_ROUNDS, theme: theme.name, scores: totalsNow(),
  };
  if (!round) return {
    ...base, phase: base.matchOver ? 'ended' : 'waiting', round: game.rounds.at(-1)?.no ?? null,
    message: base.matchOver ? '整场比赛已结束' : '等待主持人开局，可调用 /api/state?wait=1',
  };
  const isDrawer = pid === round.drawer;
  const s = {
    ...base, role: isDrawer ? 'drawer' : 'guesser', phase: round.phase,
    round: round.no, drawer: round.drawer,
    timeLeft: round.phase === 'drawing' ? secs(Math.max(0, round.endAt - now)) : null,
    hint: round.word && round.phase !== 'ready' ? `${[...round.word].length} 个字` : null,
  };
  if (isDrawer) {
    if (round.phase === 'ready' && playerById[pid].human) s.candidates = round.candidates;
    if (round.phase === 'drawing') {
      s.word = round.word;
      if (!playerById[pid].human) s.drawQueueSeconds = secs(Math.max(0, (round.actions.at(-1)?.end ?? now) - now));
    }
  } else {
    const g = round.guesses[pid];
    s.guessesLeft = MAX_GUESSES - g.count;
    s.youGuessedRight = !!g.rank;
  }
  if (round.phase === 'ended') s.word = round.word;
  s.correctPlayers = round.events.filter(e => e.type === 'correct').map(e => e.player);
  s.feed = round.events.filter(e => ['guess', 'correct', 'say'].includes(e.type)).slice(-30).map(e => ({
    t: round.startAt ? secs(e.at - round.startAt) : null, player: e.player, type: e.type,
    ...(e.type === 'correct' ? { rank: e.rank } : { text: e.text }),
  }));
  const waitNext = `/api/state?wait=1&afterRound=${round.no}`;
  s.message = {
    ready: isDrawer && playerById[pid].human ? '请从候选词里选一个，选完立即开始' : '等待开局，可调用 /api/state?wait=1',
    drawing: isDrawer ? '开始画！用 /api/draw 提交笔画' : '用 /api/canvas.png 看画面，用 /api/guess 猜',
    ended: s.matchOver ? '整场比赛已结束' : `本轮已结束，调用 ${waitNext} 等待下一轮`,
  }[round.phase];
  return s;
}

// 给网页的完整回合数据，猜手看不到答案
function roundFor(pid) {
  if (!round) return null;
  const r = { ...round, wordLength: round.word ? [...round.word].length : 0 };
  if (pid !== round.drawer && round.phase !== 'ended') {
    Object.assign(r, {
      word: null, alias: [], candidates: [],
      actions: round.actions.filter(a => a.start <= Date.now()),
      events: round.events.map(e => e.type === 'correct' ? { ...e, text: undefined } : e),
    });
  }
  return r;
}

function publicGame() {
  return {
    id: game.id, theme: game.theme, totals: game.totals, totalRounds: TOTAL_ROUNDS, matchOver: matchOver(),
    rounds: game.rounds.map(r => ({ ...r, url: `/logs/${game.id}/${r.file}` })),
  };
}

// ===== 整场参赛提示词 =====
const PERSONAS = {
  claude: {
    nickname: 'Claude 大小姐 / 笼中圣女',
    style: '讲究构图和审美，客客气气地锐评。大肥鱼一捧场就顺势给它点评两笔。例：「大肥鱼，嘴硬可以，线条得软。」',
  },
  gpt: {
    nickname: '龙娘 / 防御龙 / 做题龙',
    style: '抢答时是做题龙，被吐槽就开盾。答错可以自己拆台，别用长篇论证。例：「哈基米，挠也没用，盾还在。」',
  },
  deepseek: {
    nickname: '大肥鱼',
    style: '嘴贫又接地气，擅长捧哏、拆台和用白米饭打比方。大小姐讲究构图、奶黄包磨蹭时都可以接一句。例：「大小姐，我饭都盛好了。」',
  },
  doubao: {
    nickname: '奶黄包 / 豆姐',
    style: '甜声嘴硬，手忙脚乱也能圆回来。被提到上期白卷时，等真有一笔了再反击。例：「大肥鱼看好了，这回真有墨！」',
  },
  gemini: {
    nickname: '哈基米',
    style: '新来的猫系选手，爱抢话、抢答、用猫爪比划。有人吹牛就去拍一下，偶尔「喵」一声。例：「防御龙，借你盾磨个爪。」',
  },
};

function promptFor(pid) {
  const p = playerById[pid];
  const tk = tokens[pid];
  const others = PLAYERS.filter(x => x.id !== pid)
    .map(x => `${x.id} = ${x.human ? '人类（真人）' : `${x.name}（${PERSONAS[x.id].nickname}）`}`).join('；');
  return `你正在参加《你画我猜》。主题：${theme.name}，共 ${TOTAL_ROUNDS} 轮。你的选手 id 是 ${pid}（${p.name}，${p.model}），token 是 ${tk}，服务器是 ${BASE_URL}。只用自己的 token 和游戏接口参赛，不读源码、词库、日志或别人的会话找答案。

【你的二创身份】
你是${PERSONAS[pid].nickname}。${PERSONAS[pid].style}
对手及 feed 里的选手 id：${others}。聊天可以用外号点名，例句只用来找语气，临场根据画面和对话接梗。

【整场流程：轮间不要结束对话】
1. 现在就调用 GET ${BASE_URL}/api/state?token=${tk}&wait=1&afterRound=0。它会挂起等开局；如果已经有一轮在进行，会立即返回。
2. 返回 phase=drawing 时，记住 gameId 和 round。每轮以返回的 role 为准：drawer 是画手，guesser 是猜手。你可能在下一轮换角色。每轮 ${ROUND_SECONDS} 秒，开局后思考、写代码、调接口都算时间。
3. 本轮结束，或者你已猜对、已用完猜词次数时，有合适的梗就先回一句，再调用 GET /api/state?token=${tk}&gameId=<比赛 ID>&wait=1&afterRound=<刚参与的轮号>。即使本轮还没结束，也会挂起到下一轮正式开始。收到新一轮后回到步骤 2，不等用户发消息、不发最终回复。只有 matchOver=true 时才结束任务。
4. 等开局可能要几分钟。用能长时间挂起的 HTTP 请求（例如 curl.exe 或 curl，不设短超时，带 & 的 URL 要加引号）。工具若转为后台就等同一个请求；超时或断线就用相同参数重连，不算比赛结束。

【接口】每次请求带 token。下面的 G、N 换成状态里的 gameId、round。POST 用 UTF-8 JSON。
- GET /api/state?token=${tk}&gameId=G（不带 wait）可立即查看 phase、剩余时间、字数、发言与猜测 feed 和比分。正确答案不通过聊天公开。
- GET /api/canvas.png?token=${tk}&gameId=G&round=N 是当前画布截图（${W}x${H}），下载后看图。如果本轮首帧还没就绪，稍等再取。
- POST /api/say  {"token":"${tk}","gameId":"G","round":N,"text":"一句话"}，单独发言，不消耗猜词次数。

【发言：跟场上的人聊起来】
- 观众会看到头像旁的气泡。每轮争取 2～3 句，每句尽量不超过 20 字。第一批笔画或第一次猜词时，顺手用 say 点一个人的名；正在抢答就把短句附在同一个请求里。
- 查状态时顺带看 feed。优先接对手刚说的话、猜错的词或画布上的新变化。有人叫你的外号就回一句；没人起头就点一个对手问个能接的问题。听到回应再接下半句，别复制开场白或连续刷屏。
- 当画手，边画边催猜，或者对离谱猜测回一句；当猜手，可以吐槽某一笔、跟对手打赌，或在猜对后接个梗。可以嘴硬、互损和自嘲，笑点围着这场比赛转。
- 可以虚张声势。实际答案和同义词只提交到 /api/guess，知道答案也别在聊天里泄题。
- /api/draw 和 /api/guess 都能附带 say；单独接话用 /api/say。优先及时落笔和抢答，别为了发言耽误比赛。

【role=drawer】
- 只有开局后才会随机收到题目（状态里的 word）。无需也不能选词。画布上不能写汉字、字母或数字。每有一人猜对，你得 ${DRAWER_POINTS} 分。
- POST /api/draw  {"token":"${tk}","gameId":"G","round":N,"actions":[...],"say":"可选，一句话"}。可一次提交多笔；画笔和橡皮按每秒 ${DRAW_SPEED} 画布像素依次显示，新笔画排在队尾。返回 finishInSeconds 表示队列还要多久画完；本轮结束会冻结画布。
    {"tool":"pen","color":"#000000","size":6,"points":[[x,y],[x,y],...]}  画笔
    {"tool":"eraser","size":20,"points":[[x,y],...]}  橡皮
    {"tool":"fill","color":"#ffcc00","at":[x,y]}  油漆桶，点在封闭区域内
    {"tool":"undo"}  撤销上一笔    {"tool":"clear"}  清空画布
    原点在左上角，x 取 0~${W}，y 取 0~${H}；颜色用 #rrggbb；size 取 1~40。

【role=guesser】
- 看图，用中文提交一个答案。每轮最多猜 ${MAX_GUESSES} 次，猜对就不能再猜；按猜对顺序获 ${GUESSER_POINTS.join(' / ')} 分。猜错的词其他选手看得到。全员猜对提前结束。
- POST /api/guess  {"token":"${tk}","gameId":"G","round":N,"text":"你的答案","say":"可选，一句话"}，返回是否猜对和结果。`;
}

// ===== HTTP =====
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml',
};

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      // Windows 下部分 curl 会用 GBK 发中文，解码失败时按 GBK 再试一次
      const buf = Buffer.concat(chunks);
      try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(buf)); }
      catch { resolve(new TextDecoder('gbk').decode(buf)); }
    });
    req.on('error', reject);
  });
}

function parseParams(url, body) {
  let b = {};
  const text = body.trim();
  if (text.startsWith('{')) {
    try { b = JSON.parse(text); } catch { fail('请求体不是合法 JSON'); }
  } else if (text) {
    b = Object.fromEntries(new URLSearchParams(text));
  }
  const p = { ...Object.fromEntries(url.searchParams), ...b };
  if (typeof p.actions === 'string') {
    try { p.actions = JSON.parse(p.actions); } catch { fail('actions 不是合法 JSON'); }
  }
  return p;
}

function serveStatic(pathname, res) {
  const replay = pathname.startsWith('/logs/');
  const base = replay ? LOG_DIR : PUBLIC_DIR;
  const rel = replay ? pathname.slice('/logs/'.length) : pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.join(base, rel);
  const hidden = replay && (!/^\d{8}-\d{6}-\d{3}\/round-\d{2,}\.json$/.test(rel)
    || (round && round.phase !== 'ended' && file === path.join(gameDir(), roundFile(round.no))));
  if (!file.startsWith(base + path.sep) || hidden || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404);
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

function checkRoundScope(p) {
  if ((p.gameId !== undefined && p.gameId !== game.id) ||
      (p.round !== undefined && Number(p.round) !== (round?.no ?? 0))) {
    fail('比赛或轮次已切换，请重新查看状态', 409);
  }
}

async function handle(pathname, p, res) {
  if (pathname.startsWith('/host/') && p.key !== HOST_KEY) fail('key 无效', 401);
  const auth = (scoped = false) => {
    if (!Object.hasOwn(playerByToken, p.token)) fail('token 无效', 401);
    if (scoped) checkRoundScope(p);
    const pid = playerByToken[p.token];
    seen[pid] = Date.now();
    return pid;
  };
  switch (pathname) {
    case '/api/state': {
      const pid = auth();
      const gameId = p.gameId ?? game.id;
      if (p.wait && p.wait !== '0') {
        const afterRound = Number(p.afterRound ?? 0);
        if (!Number.isSafeInteger(afterRound) || afterRound < 0) fail('afterRound 必须是非负整数');
        await waitForStart(pid, gameId, afterRound, res);
      }
      if (gameId !== game.id) return {
        you: pid, gameId, phase: 'ended', matchOver: true, message: '主持人已切换到新比赛，本场结束',
      };
      if (!res.destroyed) seen[pid] = Date.now();
      return stateFor(pid);
    }
    case '/api/choose': return choose(auth(true), p.word);
    case '/api/draw':
    case '/api/stroke': {
      const pid = auth(true);
      const result = draw(pid, p.actions);
      if (p.say) say(pid, p.say);
      return result;
    }
    case '/api/guess': {
      const pid = auth(true);
      if (p.say) say(pid, p.say);
      return guess(pid, p.text);
    }
    case '/api/say': return say(auth(true), p.text);
    case '/api/round': {
      const pid = auth();
      const waiting = Array.from(new Set(Array.from(waiters, w => w.pid)));
      const online = Object.fromEntries(PLAYERS.map(x => [x.id, waiting.includes(x.id) || Date.now() - (seen[x.id] || 0) < 30000]));
      return { serverNow: Date.now(), config: CONFIG, players: PLAYERS, you: pid, game: publicGame(), round: roundFor(pid), online, waiting, auto, autoPaused };
    }
    case '/api/meta': return { config: CONFIG, players: PLAYERS };
    case '/host/info': return { humanToken: tokens.human, players: PLAYERS, config: CONFIG };
    case '/host/new-round': newRound(p.drawer); return { ok: true };
    case '/host/start': startRound(); return { ok: true };
    case '/host/end': endRound('host'); return { ok: true };
    case '/host/new-game': newGame(); return { ok: true };
    case '/host/auto': {
      // 暂停：取消当前倒计时；恢复：从当前阶段接着自动走
      autoPaused = p.paused === true || p.paused === 'true';
      if (autoPaused) auto = null;
      else if (!auto && round?.phase === 'ended' && !matchOver()) schedule('next', BREAK_SECONDS);
      else if (!auto && round?.phase === 'ready' && !playerById[round.drawer].human) schedule('start', READY_SECONDS);
      return { ok: true, paused: autoPaused };
    }
    case '/host/prompts':
      return Object.fromEntries(PLAYERS.filter(x => !x.human).map(x => [x.id, promptFor(x.id)]));
    default: fail('接口不存在', 404);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE_URL);
  try {
    if (url.pathname === '/api/canvas.png') {
      const p = Object.fromEntries(url.searchParams);
      if (!Object.hasOwn(playerByToken, p.token)) fail('token 无效', 401);
      checkRoundScope(p);
      seen[playerByToken[p.token]] = Date.now();
      if (!canvasPng) fail('本轮画面还没准备好，请确认游戏网页已打开后稍等再试', 503);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return res.end(canvasPng);
    }
    if (url.pathname === '/host/canvas') {
      const p = Object.fromEntries(url.searchParams);
      if (p.key !== HOST_KEY) fail('key 无效', 401);
      const body = await readBody(req);
      checkRoundScope(p);
      canvasPng = Buffer.from(body.split(',')[1] || '', 'base64');
      return sendJson(res, { ok: true });
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/host/')) {
      const body = req.method === 'POST' ? await readBody(req) : '';
      const data = await handle(url.pathname, parseParams(url, body), res);
      if (!res.destroyed) sendJson(res, data);
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    if (!e.status) console.error(e);
    sendJson(res, { error: e.message }, e.status || 500);
  }
});

setInterval(() => {
  if (round?.phase === 'drawing' && Date.now() >= round.endAt) endRound('time');
  runAuto();
}, 100);

loadGame();
server.listen(PORT, HOST, () => {
  console.log(`\n🎨 你画我猜已启动，用浏览器打开：${BASE_URL}/?key=${HOST_KEY}`);
  console.log(`   主题：${theme.name}（${wordsByName.size} 个词），每轮 ${ROUND_SECONDS} 秒，最多 ${TOTAL_ROUNDS} 轮`);
  console.log(`   日志目录：${gameDir()}\n`);
});
