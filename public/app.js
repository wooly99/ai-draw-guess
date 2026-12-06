// 你画我猜 · 前端
// 直播：/?key=主持人key        回放：/?replay=/logs/<比赛>/round-01.json[&speed=2][&reveal]
const qs = new URLSearchParams(location.search);
const KEY = qs.get('key');
const REPLAY = qs.get('replay');
const SPEED = Number(qs.get('speed')) || 1;
const REVEAL = qs.has('reveal'); // 回放时全程显示答案（观众视角）
const W = 800, H = 600;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 图标来自 Lucide（ISC 协议），内联 SVG，离线可用
const ICONS = {
  pen: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  fill: '<path d="m19 11-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2c.8.8 2 .8 2.8 0L19 11Z"/><path d="m5 2 5 5"/><path d="M2 13h15"/><path d="M22 20a2 2 0 1 1-4 0c0-1.6 1.7-2.4 2-4 .3 1.6 2 2.4 2 4Z"/>',
  eraser: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  crown: '<path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/>',
  chat: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  settings: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
document.querySelectorAll('[data-icon]').forEach(el => { el.outerHTML = icon(el.dataset.icon); });

const board = $('#board');
const ctx = board.getContext('2d');
const paper = document.createElement('canvas'); // 已画完的笔画
paper.width = W; paper.height = H;
const pctx = paper.getContext('2d', { willReadFrequently: true });

const SPEECH_MS = 6000;

const S = {
  players: [], byId: {}, config: null,
  game: null, round: null, online: {}, waiting: [], token: null, offset: 0, t0: 0, prompts: {},
  pending: [], locals: [], drawing: null,
  tool: 'pen', color: '#000000', size: 6, chatMode: 'guess',
};
const now = () => REPLAY ? S.round.startAt - 2000 + (Date.now() - S.t0) * SPEED : Date.now() + S.offset;
const roundKey = () => S.round ? `${S.game?.id || 'replay'}#${S.round.no}` : '';
const roundScope = () => ({ gameId: S.game?.id, round: S.round?.no ?? 0 });

async function api(url, body) {
  const res = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const host = (name, body) => api(`/host/${name}?key=${KEY}`, body || {});

function toast(msg, cls = '') {
  const el = document.createElement('div');
  el.className = `toast ${cls}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 2500);
}

function setMeta(meta) {
  S.players = meta.players;
  S.config = meta.config;
  S.byId = Object.fromEntries(meta.players.map(p => [p.id, p]));
}

// ===== 画布 =====
function clearPaper() { pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, W, H); }
clearPaper();

function strokePath(c, a, p) {
  const pts = a.points;
  c.strokeStyle = c.fillStyle = a.color;
  c.lineWidth = a.size;
  c.lineCap = c.lineJoin = 'round';
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (total === 0) {
    c.beginPath(); c.arc(pts[0][0], pts[0][1], a.size / 2, 0, Math.PI * 2); c.fill();
    return;
  }
  let left = total * Math.min(1, p);
  c.beginPath();
  c.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length && left > 0; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const seg = Math.hypot(x1 - x0, y1 - y0);
    if (seg <= left) { c.lineTo(x1, y1); left -= seg; }
    else { const k = left / seg; c.lineTo(x0 + (x1 - x0) * k, y0 + (y1 - y0) * k); left = 0; }
  }
  c.stroke();
}

function floodFill(c, x, y, hex) {
  const img = c.getImageData(0, 0, W, H);
  const d = new Uint32Array(img.data.buffer);
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  const fill = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  const start = Math.min(H - 1, y | 0) * W + Math.min(W - 1, x | 0);
  const target = d[start];
  if (target === fill) return;
  const tr = target & 255, tg = (target >> 8) & 255, tb = (target >> 16) & 255;
  const match = v => Math.abs((v & 255) - tr) + Math.abs(((v >> 8) & 255) - tg) + Math.abs(((v >> 16) & 255) - tb) < 90;
  const seen = new Uint8Array(W * H);
  const stack = [start];
  while (stack.length) {
    const i = stack.pop();
    if (seen[i]) continue;
    seen[i] = 1;
    if (!match(d[i])) continue;
    d[i] = fill;
    const px = i % W;
    if (px > 0) stack.push(i - 1);
    if (px < W - 1) stack.push(i + 1);
    if (i >= W) stack.push(i - W);
    if (i < W * (H - 1)) stack.push(i + W);
  }
  c.putImageData(img, 0, 0);
}

function applyAction(c, a) {
  if (a.tool === 'clear') { c.fillStyle = '#fff'; c.fillRect(0, 0, W, H); }
  else if (a.tool === 'fill') floodFill(c, a.at[0], a.at[1], a.color);
  else strokePath(c, a, 1);
}

// 服务器返回之前，先把自己刚提交的笔画合进来，避免闪一下
function allActions() {
  const list = S.round.actions;
  if (!S.pending.length) return list;
  const ids = new Set(list.map(a => a.id));
  S.pending = S.pending.filter(a => !ids.has(a.id));
  return list.concat(S.pending);
}

// 直播和回放共用时间轴；到结算时冻结画布，不继续播放队列。
let drawnIds = [], paperKey = '', boardSig = '';
function renderBoard() {
  const t = S.round ? Math.min(now(), S.round.endedAt ?? S.round.endAt ?? Infinity) : 0;
  const done = [];
  let partial = null;
  if (S.round) {
    for (const a of allActions()) {
      if (a.start > t) break;
      if (a.end > t) { partial = { a, p: (t - a.start) / (a.end - a.start) }; break; }
      if (a.tool === 'undo') done.pop(); else done.push(a);
    }
  }
  const ids = done.map(a => a.id);
  const key = roundKey();
  if (key !== paperKey || drawnIds.length > ids.length || drawnIds.some((id, i) => ids[i] !== id)) {
    clearPaper();
    drawnIds = [];
    paperKey = key;
  }
  for (const a of done.slice(drawnIds.length)) applyAction(pctx, a);
  drawnIds = ids;
  ctx.drawImage(paper, 0, 0);
  if (partial && (partial.a.tool === 'pen' || partial.a.tool === 'eraser')) strokePath(ctx, partial.a, partial.p);
  const liveStrokes = canDraw() && t < S.round.endAt ? S.locals : [];
  for (const a of liveStrokes) strokePath(ctx, a, 1);
  boardSig = `${key}|${ids.join(',')}|${partial ? partial.a.id + ':' + Math.round(partial.p * 20) : ''}|${liveStrokes.map(a => a.points.length)}`;
}

// 把当前画面传给服务器，AI 通过 /api/canvas.png 看图
let uploadedSig = '', uploading = false;
async function uploadCanvas() {
  if (!S.game || uploading) return;
  renderBoard(); // 浏览器在后台时 requestAnimationFrame 会暂停，这里补一次
  const sig = `${S.game.id}|${boardSig}`;
  if (sig === uploadedSig) return;
  uploading = true;
  try {
    const query = new URLSearchParams({ key: KEY, ...roundScope() });
    const res = await fetch(`/host/canvas?${query}`, { method: 'POST', body: board.toDataURL('image/png') });
    if (res.ok) uploadedSig = sig;
  } catch (e) { console.warn(e); }
  uploading = false;
}

// ===== 界面 =====
function phaseOf(r, t) {
  if (!r) return 'none';
  if (!REPLAY) return r.phase;
  if (t < r.startAt) return 'ready';
  if (r.endedAt && t >= r.endedAt) return 'ended';
  return 'drawing';
}

function scoresOf(r, evs) {
  const delta = Object.fromEntries(S.players.map(p => [p.id, 0]));
  const base = r ? r.totalsBefore : (S.game?.totals || {});
  for (const e of evs) {
    if (e.type !== 'correct') continue;
    delta[e.player] += e.points;
    delta[r.drawer] += e.drawerPoints;
  }
  const total = Object.fromEntries(S.players.map(p => [p.id, (base[p.id] || 0) + delta[p.id]]));
  return { total, delta };
}

const avatarText = p => esc([...p.name][0]);
const ava = p => `<div class="ava" style="--c:${p.color}" aria-hidden="true">${avatarText(p)}</div>`;

function wordHtml(r, ph) {
  if (ph === 'none') return `<span class="dim">${S.game?.matchOver ? '比赛已结束' : '等待开始'}</span>`;
  if (ph === 'ready') return `<span class="dim">${!REPLAY && r.drawer === 'human' ? '请选词' : '等待开局'}</span>`;
  const show = ph === 'ended' || REVEAL || (!REPLAY && r.drawer === 'human');
  const chars = r.word ? [...r.word] : [];
  if (show && r.word) return chars.map(ch => `<span class="ch on">${esc(ch)}</span>`).join('');
  const len = chars.length || r.wordLength;
  return '<span class="ch"></span>'.repeat(len) + `<span class="len">${len} 个字</span>`;
}

function playersHtml(r, ph, evs, total, delta) {
  const max = Math.max(...Object.values(total));
  return S.players.map(p => {
    const isDrawer = r && r.drawer === p.id;
    const correct = evs.find(e => e.type === 'correct' && e.player === p.id);
    const misses = evs.filter(e => e.type === 'guess' && e.player === p.id).length;
    let status = '';
    if (isDrawer) status = `<span class="tag drawer">${icon('pen')}画手</span>`;
    else if (correct) status = `<span class="tag ok">${icon('check')}第 ${correct.rank} 个猜对</span>`;
    else if (r && ph !== 'ready') {
      const slots = Array.from({ length: S.config.maxGuesses }, (_, i) => i < misses ? icon('x') : '<i></i>');
      status = `<span class="dots" role="img" aria-label="猜错 ${misses} 次，剩余 ${S.config.maxGuesses - misses} 次">${slots.join('')}</span>`;
    }
    const crown = max > 0 && total[p.id] === max ? `<span class="crown">${icon('crown')}</span>` : '';
    const plus = r && delta[p.id] ? `<small>+${delta[p.id]}</small>` : '';
    const cls = [isDrawer && 'drawer', correct && 'correct'].filter(Boolean).join(' ');
    return `<div id="player-${p.id}" class="player ${cls}" style="--c:${p.color}">
      ${ava(p)}
      <div class="pinfo">
        <div class="pname">${esc(p.name)}${crown}</div>
        <div class="pmodel">${esc(p.model)}</div>
        <div class="pbottom">${status}<div class="pscore">${plus}${total[p.id]}</div></div>
      </div>
      <div class="speech-bubble" hidden><span></span></div>
    </div>`;
  }).join('');
}

function updateSpeech(evs, t) {
  const latest = new Map();
  for (const e of evs) if (e.type === 'say' && t - e.at < SPEECH_MS) latest.set(e.player, e);
  for (const p of S.players) {
    const card = $(`#player-${p.id}`);
    const bubble = card.querySelector('.speech-bubble');
    const event = latest.get(p.id);
    bubble.hidden = !event;
    card.classList.toggle('talking', !!event);
    if (event && bubble.firstElementChild.textContent !== event.text) {
      bubble.firstElementChild.textContent = event.text;
    }
  }
}

function feedHtml(r, e) {
  const p = S.byId[e.player];
  const msg = (cls, tag, text) => `<div class="msg ${cls}" style="--c:${p.color}">
    <div class="mava" aria-hidden="true">${avatarText(p)}</div>
    <div class="mbody"><div class="mname">${esc(p.name)}${tag}</div><div class="mtext">${esc(text)}</div></div></div>`;
  switch (e.type) {
    case 'start': return `<div class="sys">第 ${r.no} 轮开始 · <b>${esc(p.name)}</b> 作画</div>`;
    case 'say': return msg('', '', e.text);
    case 'guess': return msg('guess', `<span class="mini miss">${icon('x')}猜错</span>`, e.text);
    case 'correct': return `<div class="sys ok">${icon('check')}${esc(p.name)} 猜对了 +${e.points}</div>`;
    case 'end': return `<div class="sys">${{ all: '全员猜对', time: '时间到' }[e.reason] || '本轮结束'} · 答案是 <b>${esc(r.word)}</b></div>`;
  }
  return '';
}

// 自动流程的剩余秒数；回放和暂停时为 0
function autoLeft(action) {
  if (REPLAY || !S.auto || S.auto.action !== action) return 0;
  return Math.max(0, Math.ceil((S.auto.at - now()) / 1000));
}
const countdown = (text, s) => s ? `<div class="countdown"><b>${s}</b>${text}</div>` : '';

function overlayHtml(r, ph, total, delta) {
  if (ph === 'none') return `<div class="card"><h2>你画我猜</h2><div class="muted">${S.game?.matchOver ? '本场比赛已结束' : '等待主持人开始新一轮'}</div></div>`;
  if (ph === 'ready') {
    const d = S.byId[r.drawer];
    const start = autoLeft('start');
    let extra = REPLAY ? '<div class="muted">即将开始</div>'
      : start ? countdown('秒后开局，开局时随机抽题', start) : '<div class="muted">开局后随机抽题</div>';
    if (!REPLAY && r.drawer === 'human') {
      extra = `<div class="muted">选一个词，选完立刻开始</div><div class="choices">${r.candidates.map(w => `<button data-word="${esc(w)}">${esc(w)}</button>`).join('')}</div>`;
    }
    return `<div class="card">${ava(d)}<div class="sub">第 ${r.no} 轮 · 主题「${esc(r.theme)}」</div><h2>${esc(d.name)} 作画</h2>${extra}</div>`;
  }
  if (ph === 'ended') {
    const gains = S.players.map(p => `<div class="gain">${ava(p)}<b class="${delta[p.id] ? '' : 'zero'}">+${delta[p.id]}</b></div>`).join('');
    let final = '';
    if (!REPLAY && S.game.matchOver) {
      final = '<div class="ranking">' + [...S.players].sort((a, b) => total[b.id] - total[a.id])
        .map((p, i) => `<div class="rank"><span class="no">${i + 1}</span>${ava(p)}<span>${esc(p.name)}</span><b>${total[p.id]}</b></div>`).join('') + '</div>';
    }
    const next = countdown('秒后进入下一轮', autoLeft('next'));
    return `<div class="card"><div class="sub">答案是</div><h1>${esc(r.word)}</h1><div class="gains">${gains}</div>${final}${next}</div>`;
  }
  return '';
}

// 开始、猜对、结束保留居中提示；普通发言单独在选手旁显示。
const seenFx = new Set();
function effects(evs, t) {
  for (const e of evs) {
    if (!['start', 'correct', 'end'].includes(e.type) || t - e.at > 3000) continue;
    const k = `${roundKey()}:${e.id}`;
    if (seenFx.has(k)) continue;
    seenFx.add(k);
    if (e.type === 'correct') pop(`${icon('check')}${esc(S.byId[e.player].name)} 猜对了 +${e.points}`);
    if (e.type === 'start') pop('开始！', 'info');
    if (e.type === 'end') pop({ all: '全员猜对！', time: '时间到！' }[e.reason] || '本轮结束', 'info');
  }
}

function pop(html, cls = '') {
  const el = document.createElement('div');
  el.className = `pop ${cls}`;
  el.innerHTML = html;
  el.addEventListener('animationend', () => el.remove());
  $('#round-effects').append(el);
}

const cache = {};
function set(sel, value, html) {
  if (cache[sel] === value) return;
  cache[sel] = value;
  if (html) $(sel).innerHTML = value; else $(sel).textContent = value;
}

function canGuess() {
  const r = S.round, g = r?.guesses?.human;
  return !REPLAY && r?.phase === 'drawing' && r.drawer !== 'human' && g && !g.rank && g.count < S.config.maxGuesses;
}
const canDraw = () => !REPLAY && S.round?.drawer === 'human' && S.round.phase === 'drawing';

function updateChatInput() {
  const guessing = S.chatMode === 'guess';
  const guessable = canGuess();
  for (const button of document.querySelectorAll('#mode button')) {
    const selected = button.dataset.mode === S.chatMode;
    button.classList.toggle('on', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  $('#input-row button').disabled = guessing ? !guessable : !S.round;
  $('#chat-input').placeholder = !guessing ? '说点什么…' : guessable
    ? `输入答案（还剩 ${S.config.maxGuesses - S.round.guesses.human.count} 次）`
    : '当前不能猜词';
}

let feedSig = '';
function updateUI() {
  const r = S.round, t = r ? now() : Date.now();
  const ph = phaseOf(r, t);
  const evs = !r ? [] : REPLAY ? r.events.filter(e => e.at <= t) : r.events;
  const { total, delta } = scoresOf(r, evs);

  set('#round-no', r ? `第 ${r.no} / ${S.config.totalRounds} 轮` : '准备中');
  set('#theme', r?.theme || S.game?.theme || '');
  const ms = ph === 'drawing' ? Math.max(0, r.endAt - t) : ph === 'ended' ? 0 : S.config.roundSeconds * 1000;
  const left = Math.ceil(ms / 1000);
  set('#time', String(left));
  $('#timer-ring').style.strokeDashoffset = 131.95 * (1 - ms / (S.config.roundSeconds * 1000));
  $('#timer').classList.toggle('urgent', ph === 'drawing' && left <= 10);
  set('#word', wordHtml(r, ph), true);
  set('#players', playersHtml(r, ph, evs, total, delta), true);
  updateSpeech(evs, t);
  set('#overlay', overlayHtml(r, ph, total, delta), true);
  $('#overlay').className = ph === 'drawing' ? '' : `show ${ph}`;

  const sig = `${roundKey()}|${evs.length}|${ph}`;
  if (sig !== feedSig) {
    feedSig = sig;
    $('#feed').innerHTML = r ? evs.map(e => feedHtml(r, e)).join('') : '';
    $('#feed').scrollTop = 1e9;
  }
  effects(evs, t);

  $('#toolbar').classList.toggle('off', !canDraw());
  board.classList.toggle('drawable', canDraw());

  updateChatInput();

  if (!REPLAY) updateHost();
}

// ===== 主持人面板 =====
function updateHost() {
  const phase = S.round?.phase;
  $('#host [data-host="new-round"]').disabled = phase === 'drawing' || !!S.game?.matchOver;
  $('#host [data-host="start"]').disabled = phase !== 'ready' || S.round?.drawer === 'human';
  $('#host [data-host="end"]').disabled = phase !== 'drawing';
  set('#host [data-host="auto"]', S.autoPaused ? '恢复自动' : '暂停自动');
  set('#host-online', S.players.filter(p => !p.human).map(p => {
    const status = S.waiting.includes(p.id) ? '<small>等待中</small>' : '';
    return `<span class="${S.online[p.id] ? 'on' : ''}">${esc(p.name)}${status}</span>`;
  }).join(''), true);
  set('#host-replays', (S.game?.rounds || []).map(x =>
    `<a href="/?replay=${x.url}" target="_blank">第 ${x.no} 轮 · ${esc(S.byId[x.drawer].name)} 画「${esc(x.word)}」${icon('play')}</a>`).join(''), true);
}

function renderPrompts() {
  $('#host-prompts').innerHTML = S.players.filter(p => !p.human).map(p =>
    `<div class="p"><span>${esc(p.name)}</span><button data-copy="${p.id}">复制整场提示词</button></div>`).join('');
}

$('#host').addEventListener('click', async e => {
  const b = e.target.closest('[data-host]');
  const c = e.target.closest('[data-copy]');
  try {
    if (b) {
      const name = b.dataset.host;
      if (name === 'new-game' && !confirm('开始新比赛？总分会清零（旧比赛的日志会保留）')) return;
      const body = name === 'new-round' ? { drawer: $('#host-drawer').value || undefined }
        : name === 'auto' ? { paused: !S.autoPaused } : {};
      await host(name, body);
      await poll();
    }
    if (c) {
      await navigator.clipboard.writeText(S.prompts[c.dataset.copy]);
      toast(`已复制 ${S.byId[c.dataset.copy].name} 的整场提示词`, 'ok');
    }
  } catch (err) { toast(err.message, 'err'); }
});
$('#host-toggle').addEventListener('click', () => $('#host').classList.toggle('hidden'));
addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === 'h' || e.key === 'H') $('#host').classList.toggle('hidden');
  if (REPLAY && (e.key === 'r' || e.key === 'R')) { S.t0 = Date.now(); seenFx.clear(); }
});

// ===== 真人操作 =====
$('#overlay').addEventListener('click', async e => {
  const b = e.target.closest('[data-word]');
  if (!b) return;
  try { await api('/api/choose', { token: S.token, ...roundScope(), word: b.dataset.word }); await poll(); }
  catch (err) { toast(err.message, 'err'); }
});

$('#mode').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  S.chatMode = b.dataset.mode;
  updateChatInput();
  $('#chat-input').focus();
});
$('#chat-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  const guessing = S.chatMode === 'guess';
  if (!text || !S.round || (guessing && !canGuess())) return;
  input.value = '';
  const body = { token: S.token, ...roundScope(), text };
  try {
    if (guessing) {
      const res = await api('/api/guess', body);
      toast(res.message, res.correct ? 'ok' : '');
    } else {
      await api('/api/say', body);
    }
    await poll();
  } catch (err) { toast(err.message, 'err'); }
});

async function sendDraw(actions, local) {
  const key = roundKey();
  try {
    const res = await api('/api/draw', { token: S.token, ...roundScope(), actions });
    if (key === roundKey()) S.pending.push(...res.actions);
  } catch (err) { toast(err.message, 'err'); }
  S.locals = S.locals.filter(a => a !== local);
}

function pos(e) {
  const rect = board.getBoundingClientRect();
  return [Math.round((e.clientX - rect.left) * W / rect.width), Math.round((e.clientY - rect.top) * H / rect.height)];
}
board.addEventListener('pointerdown', e => {
  if (!canDraw()) return;
  const p = pos(e);
  if (S.tool === 'fill') return sendDraw([{ tool: 'fill', color: S.color, at: p }]);
  board.setPointerCapture(e.pointerId);
  const eraser = S.tool === 'eraser';
  S.drawing = { tool: S.tool, color: eraser ? '#ffffff' : S.color, size: eraser ? S.size * 2 : S.size, points: [p], t0: performance.now() };
  S.locals.push(S.drawing);
});
board.addEventListener('pointermove', e => {
  const a = S.drawing;
  if (!a) return;
  const p = pos(e), last = a.points.at(-1);
  if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 3) a.points.push(p);
});
const finishStroke = () => {
  const a = S.drawing;
  if (!a) return;
  S.drawing = null;
  sendDraw([{ tool: a.tool, color: a.color, size: a.size, points: a.points, duration: performance.now() - a.t0 }], a);
};
board.addEventListener('pointerup', finishStroke);
board.addEventListener('pointercancel', finishStroke);

const COLORS = [
  '#ffffff', '#c1c1c1', '#ef130b', '#ff7100', '#ffe400', '#00cc00', '#00b2ff', '#231fd3', '#a300ba', '#d37caa', '#a0522d', '#592f2a', '#ecbcb4',
  '#000000', '#4c4c4c', '#740b07', '#c23800', '#e8a200', '#005510', '#00569e', '#0e0865', '#550069', '#a75574', '#63300d', '#492f31', '#d1a3a4',
];
$('#palette').innerHTML = COLORS.map(c => `<button data-color="${c}" style="background:${c}"></button>`).join('');
function syncToolbar() {
  document.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('on', b.dataset.color === S.color));
  document.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === S.tool));
  document.querySelectorAll('[data-size]').forEach(b => b.classList.toggle('on', +b.dataset.size === S.size));
}
$('#toolbar').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.color) { S.color = b.dataset.color; if (S.tool === 'eraser') S.tool = 'pen'; }
  if (b.dataset.tool) S.tool = b.dataset.tool;
  if (b.dataset.size) S.size = +b.dataset.size;
  if (b.dataset.act) sendDraw([{ tool: b.dataset.act }]);
  syncToolbar();
});
syncToolbar();

// ===== 启动 =====
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const d = await api(`/api/round?token=${S.token}`);
    const oldKey = roundKey();
    S.offset = d.serverNow - Date.now();
    S.game = d.game;
    S.online = d.online;
    S.waiting = d.waiting;
    S.auto = d.auto;
    S.autoPaused = d.autoPaused;
    S.round = d.round;
    if (roundKey() !== oldKey) {
      S.pending = [];
      S.locals = [];
      S.drawing = null;
    }
  } catch (e) { console.warn(e); }
  polling = false;
}

async function initLive() {
  if (!KEY) throw new Error('请用服务器控制台打印的地址打开（带 ?key=）');
  const [info, prompts] = await Promise.all([host('info'), host('prompts')]);
  setMeta(info);
  S.token = info.humanToken;
  S.prompts = prompts;
  renderPrompts();
  $('#host-drawer').innerHTML = '<option value="">画手：自动轮换</option>' +
    info.players.map(p => `<option value="${p.id}">画手：${esc(p.name)}</option>`).join('');
  await poll();
  setInterval(poll, 300);
  setInterval(uploadCanvas, 500);
}

async function initReplay() {
  const [meta, r] = await Promise.all([api('/api/meta'), fetch(REPLAY).then(x => x.json())]);
  setMeta({
    players: meta.players.filter(p => Object.hasOwn(r.totalsBefore, p.id)),
    config: {
      ...meta.config,
      totalRounds: r.totalRounds ?? 10,
      maxGuesses: r.maxGuesses ?? 5,
      roundSeconds: (r.endAt - r.startAt) / 1000 || meta.config.roundSeconds,
    },
  });
  S.round = r;
  S.t0 = Date.now();
  document.body.classList.add('replay');
  $('#host').remove();
  $('#host-toggle').remove();
}

function loop() { renderBoard(); requestAnimationFrame(loop); }
(REPLAY ? initReplay() : initLive())
  .then(() => { loop(); updateUI(); setInterval(updateUI, 100); })
  .catch(e => { document.body.innerHTML = `<p class="fatal">${esc(e.message)}</p>`; });
