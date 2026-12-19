const $ = (id) => document.getElementById(id);

let ws = null;
let myId = null;
let myRoom = 'main';
let myName = '';
let myRealName = '';
let state = null;
let selected = new Set();    // 选中的牌 id
let declareAutoSent = false;
let asMap = {};              // 配牌 id -> 变成的点数
let pickerTarget = null;
let handOrder = [];          // 本地手牌顺序
let lastRoundNo = -1;
let lastHandKey = '';
let toastTimer = null;
let reconnectTimer = null;
let reconnectCount = 0;
let lastTurnKey = '';
let lastChaAt = 0;
let fireworksShown = false;
let declareTick = null;
let drag = null;

const VALUE_TO_LABEL = { 3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'10',11:'J',12:'Q',13:'K',14:'A',15:'2' };
const CHA_WINDOW = 20000;   // 差的有效窗口，和后端保持一致

/* ---------------- 连接 ---------------- */
function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.onopen = () => {
    reconnectCount = 0;
    $('offline').hidden = true;
    ws.send(JSON.stringify({
      type: 'join',
      data: { roomId: myRoom, name: myName, realName: myRealName, playerId: myId },
    }));
  };

  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'dismissed') {
      try { ws.onclose = null; ws.close(); } catch (e) {}
      $('game').hidden = true;
      $('login').hidden = false;
      const who = (msg.data && msg.data.by) || '有人';
      toast(`${who} 把房间解散了，全部退出`, 3800);
      return;
    }

    if (msg.type === 'joined') {
      myId = msg.data.playerId;
      try {
        // playerId 存 sessionStorage：每个标签页独立，方便自己开四个窗口测试
        sessionStorage.setItem('card_playerId', myId);
        localStorage.setItem('card_room', myRoom);
        localStorage.setItem('card_name', myName);
      } catch {}
      $('login').hidden = true;
      $('game').hidden = false;
    } else if (msg.type === 'state') {
      applyState(msg.data);
    } else if (msg.type === 'error') {
      toast(msg.data);
      if (String(msg.data).includes('无法加入') || String(msg.data).includes('房间已满')) {
        try { sessionStorage.removeItem('card_playerId'); } catch {}
        myId = null;
        $('login').hidden = false;
        $('game').hidden = true;
      }
    }
  };

  ws.onclose = (ev) => {
    if (ev && ev.code === 4001) {
      try { ws = null; } catch (e) {}
      $('game').hidden = true;
      $('login').hidden = false;
      toast('房间已解散，全部退出', 3500);
      return;
    }
    if (!myId) return;
    reconnectCount++;
    if (reconnectCount > 30) {
      $('offline').hidden = false;
      return;
    }
    const wait = Math.min(600 * reconnectCount, 5000);
    if (reconnectCount === 1 || reconnectCount % 5 === 0) {
      toast(`连接断开，正在重连…（第 ${reconnectCount} 次）`, 1600);
    }
    reconnectTimer = setTimeout(connect, wait);
  };
}

function send(type, data) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type, data }));
}

// 手机锁屏 / 切后台回来：连接往往已经断了，主动补一条
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (myId && (!ws || ws.readyState !== 1)) {
    reconnectCount = 0;
    connect();
  }
  // 切回来先重画一次，别让界面停在旧状态
  if (state) {
    renderPending = false;
    render();
  }
});

// 调试入口
window.__game = { send, getState: () => state };

/* ---------------- 状态处理 ---------------- */
function applyState(s) {
  const prev = state;
  const prevHandKey = prev ? prev.myHand.map(c => c.id).sort().join(',') : '';
  state = s;
  window.__state = s;   // 便于调试

  // 手牌变了才清空选择，避免别人提交时把我选的牌清掉
  const nowHandKey = s.myHand.map(c => c.id).sort().join(',');
  if (nowHandKey !== prevHandKey) {
    selected.clear();
    asMap = {};
  }

  // 我的回合结束了（出过牌 / 被跳过）→ 选中的牌自动放回去
  const wasMine = prev && prev.phase === 'PLAYING' && prev.turn === prev.mySeat;
  const isMine = s.phase === 'PLAYING' && s.turn === s.mySeat;
  if (wasMine && !isMine) {
    selected.clear();
    asMap = {};
  }

  // 新一局开头：中间弹一下"打几 · 谁的场"
  if (!prev || prev.roundNo !== s.roundNo) {
    showRoundBanner(s);
  }

  // 新一局或手牌变化大时重置顺序
  const key = s.myHand.map(c => c.id).join(',');
  if (s.roundNo !== lastRoundNo || key !== lastHandKey) {
    if (s.roundNo !== lastRoundNo) {
      handOrder = defaultSort(s.myHand).map(c => c.id);
      selected.clear();
      asMap = {};
    } else {
      syncHandOrder();
    }
    lastRoundNo = s.roundNo;
    lastHandKey = key;
  }

  scheduleRender();

  if (s.phase === 'DECLARE') startDeclareTick();
  else stopDeclareTick();
}

let bannerTimer = null;

function showRoundBanner(s) {
  if (!s || s.phase === 'WAITING' || s.phase === 'TEAM') return;
  const el = $('roundBanner');
  if (!el) return;
  const lv = (typeof VALUE_TO_LABEL !== 'undefined' && VALUE_TO_LABEL[s.currentLevel]) || '';
  const team = s.fieldTeam === 0 ? 'A' : 'B';
  el.textContent = `打 ${lv} · ${team} 队场`;
  el.hidden = false;
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.hidden = true; }, 2900);
}

function defaultSort(cards) {
  return cards.slice().sort((a, b) => {
    if (a.joker !== b.joker) return a.joker ? -1 : 1;
    if (a.joker && b.joker) return b.rank.localeCompare(a.rank);
    if (a.value !== b.value) return b.value - a.value;
    return a.suit.localeCompare(b.suit);
  });
}

function syncHandOrder() {
  const ids = state.myHand.map(c => c.id);
  const kept = handOrder.filter(id => ids.includes(id));
  for (const c of defaultSort(state.myHand)) {
    if (!kept.includes(c.id)) kept.push(c.id);
  }
  handOrder = kept.length === ids.length ? kept : defaultSort(state.myHand).map(c => c.id);
}

/* ---------------- 渲染 ---------------- */
function relativeSeat(seat) {
  return (seat - state.mySeat + 4) % 4;
}

function isLevelCard(card) {
  return !card.joker && card.value === state.currentLevel;
}

function makeCard(card, mini = false) {
  const el = document.createElement('div');
  const isRed = card.suit === 'H' || card.suit === 'D';
  const isFake = !!card.joker && !!card.as;
  el.className = (mini ? 'mini' : 'card') + (isRed ? ' red' : '') + (card.joker ? ' joker' : '') + (isFake ? ' fake' : '');

  if (mini) {
    if (card.joker) {
      el.textContent = card.as ? VALUE_TO_LABEL[card.as] : card.rank;
    } else {
      el.textContent = ({ S:'♠', H:'♥', D:'♦', C:'♣' }[card.suit]) + card.rank;
    }
    return el;
  }

  if (card.joker) {
    const face = card.as ? VALUE_TO_LABEL[card.as] : (card.rank === '大王' ? '大王' : '小王');
    el.innerHTML = `<span class="rank">${face}</span><span class="suit">变</span>`;
  } else {
    const suit = { S:'♠', H:'♥', D:'♦', C:'♣' }[card.suit];
    el.innerHTML = `<span class="rank">${card.rank}</span><span class="suit">${suit}</span>`;
  }
  if (isLevelCard(card)) el.style.border = '2px solid #fbbf24';

  return el;
}

let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  const run = () => {
    if (!renderPending) return;
    renderPending = false;
    render();
  };
  requestAnimationFrame(run);
  // 标签页在后台时 rAF 会被挂起，这里兜底，否则界面会永远不再刷新
  setTimeout(run, 250);
}

function render() {
  try {
    renderCore();
  } catch (e) {
    // 渲染出错也不能把整个界面搞白
    console.error('渲染异常', e);
  }
}

function renderCore() {
  if (!state) return;

  const lvName = VALUE_TO_LABEL[state.currentLevel] || '?';
  $('roundInfo').textContent = `第 ${state.roundNo} 局`;
  $('levelInfo').textContent = `打 ${lvName} · ${state.fieldTeam === 0 ? 'A' : 'B'} 队场`;

  // 座位
  const seatMap = { 1: 'seat1', 2: 'seat2', 3: 'seat3' };
  const posName = { 1: 'left', 2: 'top', 3: 'right' };
  for (const p of state.players) {
    const rel = relativeSeat(p.seat);
    if (rel === 0) continue;
    const box = $(seatMap[rel]);
    if (!box) continue;
    const sameTeam = p.seat % 2 === state.mySeat % 2;
    const finished = state.finishOrder.includes(p.seat);
    const isSticker = (state.stickSeats || []).includes(p.seat);
    const activeNow = state.turn === p.seat && state.phase === 'PLAYING';
    box.className = 'seat seat-' + posName[rel]
      + (activeNow ? ' active' : '')
      + ((finished || p.out) ? ' finished' : '')
      + (p.count > 0 && p.count <= 3 ? ' low-cards' : '')
      + (p.count === 0 ? ' bust' : '');

    // 只有内容真的变了才重建，避免每次广播都把座位整块重画
    const seatKey = [p.name, p.count, p.out, finished, isSticker,
      sameTeam, state.finishOrder.indexOf(p.seat)].join('|');
    if (box.dataset.sk !== seatKey) {
      box.dataset.sk = seatKey;
      box.innerHTML = `
        <div class="avatar" data-seat="${p.seat}">${escapeHtml((p.name || '?').slice(0, 1))}</div>
        <div class="name">${escapeHtml(p.name)}</div>
        <div class="tag ${sameTeam ? '' : 'opp'}">${sameTeam ? '队友' : '对手'}</div>
        <div class="count">${p.out ? '本局退出' : `剩 ${p.count} 张`}</div>
        ${isSticker ? '<div class="stick-badge">立棍</div>' : ''}
        ${finished ? `<div class="finish-rank">第${state.finishOrder.indexOf(p.seat) + 1}名</div>` : ''}
        <div class="played" id="played${rel}"></div>
      `;
      const av = box.querySelector('.avatar');
      if (av) {
        av.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isRageMode() && p.seat !== state.mySeat) {
            throwEgg(p.seat);
            return;
          }
          openProfile(p.seat, av);
        });
      }
    }
  }

  // 我的信息
  const teamEl = $('myTeam');
  if (state.myTeam === 0 || state.myTeam === 1) {
    teamEl.textContent = state.myTeam === 0 ? 'A队' : 'B队';
    teamEl.className = 'team-badge team-' + state.myTeam;
  } else {
    teamEl.textContent = '—';
    teamEl.className = 'team-badge team-none';
  }

  const me = state.players.find(p => p.seat === state.mySeat);
  if (me) {
    $('myName').textContent = me.name;
    const myRank = state.finishOrder.indexOf(state.mySeat);
    let tag = '';
    if (myRank >= 0) tag = `已出完（第${myRank + 1}名）`;
    else if (me.out) tag = '本局退出';
    else if (state.phase === 'PLAYING' && state.turn === state.mySeat) tag = '轮到你了';
    if ((state.stickSeats || []).includes(state.mySeat)) tag += ' · 立棍中';
    $('myTag').textContent = tag;
  }

  // 上牌（切牌）
  const isCut = state.phase === 'CUT' && state.cutSeat === state.mySeat;
  $('cutBox').hidden = !isCut;
  if (state.phase === 'CUT' && state.cutSeat !== state.mySeat) {
    const c = state.players.find(p => p.seat === state.cutSeat);
    $('centerMsg').textContent = `${c ? c.name : '上家'} 正在上牌…`;
  }

  // 队友立棍申请
  const sr = (state.stickRequests || []).find(r => r.mateSeat === state.mySeat);
  const needAnswer = sr && sr.mateSeat === state.mySeat;
  $('stickBox').hidden = !needAnswer;
  if (needAnswer) $('stickTitle').textContent = `${sr.name} 想立棍`;

  // 场上牌
  const lp = $('lastPlay');
  lp.innerHTML = '';
  $('centerMsg').textContent = '';

  const th = state.trickHistory || [];
  if (state.phase === 'PLAYING' && th.length) {
    const wrap = document.createElement('div');
    wrap.className = 'trick-row';
    th.forEach((h, i) => {
      const isLast = i === th.length - 1;
      const grp = document.createElement('div');
      grp.className = 'trick-grp' + (isLast ? ' latest' : '');
      const who = state.players.find(p => p.seat === h.seat);

      const nm = document.createElement('div');
      nm.className = 'trick-name';
      if (isLast) {
        const rel = relativeSeat(h.seat);
        const arrow = rel === 0 ? '↓' : rel === 1 ? '←' : rel === 2 ? '↑' : '→';
        nm.innerHTML = `<span class='arrow'>${arrow}</span>${who ? escapeHtml(who.name) : '?'}`;
      } else {
        nm.textContent = who ? who.name.slice(0, 3) : '?';
      }
      grp.appendChild(nm);

      const row = document.createElement('div');
      row.className = 'mini-row';
      for (const c of h.cards) row.appendChild(makeCard(c, true));
      grp.appendChild(row);

      if (h.isCha) grp.classList.add('is-cha');
      wrap.appendChild(grp);
    });
    lp.appendChild(wrap);
  } else if (state.lastPlay) {
    const who = state.players.find(p => p.seat === state.lastPlay.seat);
    const isCha = !!state.lastPlay.isCha;
    const rel = relativeSeat(state.lastPlay.seat);
    const arrow = rel === 0 ? '↓' : rel === 1 ? '←' : rel === 2 ? '↑' : '→';
    const label = document.createElement('div');
    label.className = 'center-msg' + (isCha ? ' cha-msg' : '');
    label.innerHTML = `<span class='arrow'>${arrow}</span>${who ? escapeHtml(who.name) : '?'} ${isCha ? '差 · 谁都不能管' : '出'}`;
    lp.appendChild(label);
    const row = document.createElement('div');
    row.className = 'mini-row';
    for (const c of state.lastPlay.cards) row.appendChild(makeCard(c, true));
    lp.appendChild(row);
  } else if (state.phase === 'PLAYING' && state.turn === state.mySeat) {
    $('centerMsg').textContent = '你先出牌';
  } else if (state.phase === 'WAITING') {
    $('centerMsg').textContent = `等待玩家 ${state.players.length}/4`;
  }

  if (state.phase === 'ROUND_END' && state.lastResult) {
    const r = state.lastResult;
    $('centerMsg').textContent =
      `${r.winTeam === 0 ? 'A' : 'B'} 队获胜，升 ${r.up} 级（${VALUE_TO_LABEL[r.before]} → ${VALUE_TO_LABEL[r.after]}）`;
  } else if (state.phase === 'GAME_OVER' && state.lastResult) {
    $('centerMsg').textContent =
      `${state.lastResult.winTeam === 0 ? 'A' : 'B'} 队获胜，游戏结束`;
    if (!fireworksShown) {
      fireworksShown = true;
      playFireworks();
    }
  } else {
    fireworksShown = false;
  }

  // 赢了这一小局才显示嘲讽栏
  const rr = state.lastResult;
  const myTeamNow = (state.teamMap && state.teamMap[state.mySeat] !== undefined)
    ? state.teamMap[state.mySeat] : (state.mySeat % 2);
  const canMock = state.phase === 'ROUND_END' && rr && myTeamNow === rr.winTeam;
  $('mockBar').hidden = !canMock;
  checkMock();

  renderHand();

  // 轮到你提示
  const tip = $('turnTip');
  const gwMine = state.phase === 'GIVE_WIND' && state.giveWind
    && state.giveWind.seats.includes(state.mySeat)
    && !state.giveWind.myChoice;

  if (state.phase === 'PLAYING' && state.turn === state.mySeat) {
    tip.textContent = (state.lastPlay && !state.lastPlay.isCha)
      ? '轮到你出牌'
      : '轮到你出牌（自由出）';
    tip.className = 'turn-tip';
    tip.hidden = false;
  } else if (gwMine) {
    tip.textContent = '轮到你选择：管 还是 不管';
    tip.className = 'turn-tip wind';
    tip.hidden = false;
  } else {
    tip.hidden = true;
  }

  // 轮次变化时震动一下
  const turnKey = `${state.phase}:${state.turn}:${state.roundNo}`;
  if (turnKey !== lastTurnKey) {
    lastTurnKey = turnKey;
    if (state.phase === 'PLAYING' && state.turn === state.mySeat && navigator.vibrate) {
      navigator.vibrate(90);
    }
  }

  // 暂停
  const canPause = state.phase !== 'WAITING' && state.phase !== 'GAME_OVER';
  const paused = !!state.paused && canPause;   // 等人阶段残留的暂停不认
  $('btnPause').hidden = !canPause;
  $('btnPause').textContent = paused ? '继续' : '暂停';
  $('btnPause').classList.toggle('on', paused);
  $('pausedBar').hidden = !paused;
  if (paused) $('pausedBy').textContent = state.paused.by || '有人';

  // 按钮
  const isMyTurn = state.phase === 'PLAYING' && state.turn === state.mySeat;
  const jokersOk = [...selected].every(id => {
    const c = state.myHand.find(x => x.id === id);
    return !c || !c.joker || asMap[id];
  });
  $('btnPlay').textContent = '出牌';
  $('btnPlay').disabled = !isMyTurn || selected.size === 0 || !jokersOk || paused;
  $('btnPass').disabled = !isMyTurn || !state.lastPlay || state.lastPlay.seat === state.mySeat || paused;

  const inWind = state.phase === 'GIVE_WIND' || state.phase === 'GIVE_WIND_CHOOSE';
  const inTeam = state.phase === 'TEAM';
  const showNext = state.phase === 'ROUND_END';
  $('btnNext').hidden = !showNext;
  $('btnPlay').hidden = showNext || inWind || inTeam;
  $('btnPass').hidden = showNext || inWind || inTeam;
  $('btnSort').hidden = showNext || inWind || inTeam;
  if (showNext || inWind || inTeam) $('btnCha').hidden = true;

  // 有人喊差：黑闪 + 震动
  if (state.lastPlay && state.lastPlay.isCha && state.lastPlayAt && state.lastPlayAt !== lastChaAt) {
    lastChaAt = state.lastPlayAt;
    playBlackFlash();
    if (navigator.vibrate) navigator.vibrate([70, 50, 140]);
    const who = state.players.find(p => p.seat === state.lastPlay.seat);
    if (who) toast(`${who.name} 喊差！谁都不能管`);
  }

  if (state.lastWindFx && state.lastWindFx.at !== lastWindFxAt) {
    lastWindFxAt = state.lastWindFx.at;
    playWindFx(state.lastWindFx);
  }

  if (state.lastReact && state.lastReact.at !== lastReactAt) {
    lastReactAt = state.lastReact.at;
    showReact(state.lastReact);
  }

  updateCha();
  renderTeam();
  renderWind();
  renderDeclare();
  renderLog();
  checkChat();
}


function renderPlayed() {
  ['played1', 'played2', 'played3', 'myPlayed'].forEach(id => {
    const el = $(id);
    if (el) el.innerHTML = '';
  });
  if (!state || !state.trickHistory) return;

  const latest = {};
  for (const h of state.trickHistory) latest[h.seat] = h;

  for (const seatStr of Object.keys(latest)) {
    const seat = Number(seatStr);
    const h = latest[seat];
    const rel = relativeSeat(seat);
    const el = rel === 0 ? $('myPlayed') : $('played' + rel);
    if (!el) continue;
    for (const c of h.cards) {
      const card = makeCard(c, true);
      if (h.isCha) card.classList.add('cha-mini');
      el.appendChild(card);
    }
  }
}

function renderHand() {
  const hand = $('hand');
  const cardsKey = state.myHand.map(c => c.id + ':' + (c.as || '')).join(',');
  const key = handOrder.join(',') + '#' + cardsKey + '#' + [...selected].sort().join(',')
    + '#' + Object.keys(asMap).map(k => k + ':' + asMap[k]).sort().join(',');
  if (hand.dataset.hk === key) return;
  hand.dataset.hk = key;

  hand.innerHTML = '';
  const map = new Map(state.myHand.map(c => [c.id, c]));
  for (const id of handOrder) {
    const c = map.get(id);
    if (!c) continue;
    const el = makeCard(c);
    el.dataset.id = String(c.id);
    if (selected.has(c.id)) el.classList.add('sel');
    hand.appendChild(el);
  }
}

function renderLog() {
  const list = $('logList');
  if (!list || !state) return;
  const key = (state.log || []).join('\n');
  if (list.dataset.lk === key) return;
  list.dataset.lk = key;
  list.innerHTML = '';
  for (const line of state.log || []) {
    const d = document.createElement('div');
    d.textContent = line;
    list.appendChild(d);
  }
}


/* ---------------- 特效：黑闪 / 烟花 ---------------- */
function fxCanvas(id) {
  const c = document.createElement('canvas');
  c.id = id;
  c.className = 'fx-canvas';
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = window.innerWidth, H = window.innerHeight;
  c.width = W * dpr;
  c.height = H * dpr;
  c.style.width = W + 'px';
  c.style.height = H + 'px';
  document.body.appendChild(c);
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr);
  return { c, ctx, W, H };
}

// 差：黑闪（黑红色闪电 + 火花）
function playBlackFlash() {
  if (document.getElementById('fxBlackFlash')) return;
  const { c, ctx, W, H } = fxCanvas('fxBlackFlash');
  const cx = W / 2, cy = H / 2;
  const t0 = performance.now();

  const bolts = [];
  for (let i = 0; i < 9; i++) {
    const ang = (Math.PI * 2 * i) / 9 + (Math.random() - 0.5) * 0.6;
    bolts.push({
      ang,
      len: Math.min(W, H) * (0.36 + Math.random() * 0.3),
      segs: 6 + Math.floor(Math.random() * 4),
      jitter: 13 + Math.random() * 10,
      seed: Math.random() * 100,
    });
  }

  const sparks = [];
  for (let i = 0; i < 70; i++) {
    const a = Math.random() * Math.PI * 2;
    const sp = 3 + Math.random() * 11;
    sparks.push({
      x: cx, y: cy,
      vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
      life: 320 + Math.random() * 420,
      size: 1 + Math.random() * 2.2,
      red: Math.random() < 0.55,
    });
  }

  const gameEl = $('game');
  if (gameEl) {
    gameEl.classList.add('fx-shake');
    setTimeout(() => gameEl.classList.remove('fx-shake'), 520);
  }

  function frame(now) {
    const dt = now - t0;
    ctx.clearRect(0, 0, W, H);

    // 冲击闪光
    const flash = Math.max(0, 1 - dt / 320);
    if (flash > 0) {
      ctx.fillStyle = 'rgba(0,0,0,' + (0.55 * flash) + ')';
      ctx.fillRect(0, 0, W, H);
      const g = ctx.createRadialGradient(cx, cy, 10, cx, cy, Math.max(W, H) * 0.7);
      g.addColorStop(0, 'rgba(220,38,38,' + (0.42 * flash) + ')');
      g.addColorStop(0.45, 'rgba(120,0,0,' + (0.2 * flash) + ')');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }

    // 闪电
    const bp = Math.min(1, dt / 240);
    for (const b of bolts) {
      const fade = Math.max(0, 1 - dt / 520);
      if (fade <= 0) continue;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      for (let i = 1; i <= b.segs; i++) {
        const f = i / b.segs;
        const j = Math.sin(b.seed + i * 7.7) * b.jitter;
        const px = cx + Math.cos(b.ang) * b.len * bp * f + j;
        const py = cy + Math.sin(b.ang) * b.len * bp * f - j * 0.5;
        ctx.lineTo(px, py);
      }
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(5,5,5,' + (0.95 * fade) + ')';
      ctx.lineWidth = 5;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(239,68,68,' + (0.8 * fade) + ')';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // 火花
    for (const s of sparks) {
      if (dt > s.life) continue;
      s.x += s.vx;
      s.y += s.vy;
      s.vy += 0.22;
      const k = 1 - dt / s.life;
      ctx.globalAlpha = k;
      ctx.fillStyle = s.red ? '#ef4444' : '#111';
      ctx.beginPath();
      ctx.arc(s.x, s.y, Math.max(0.4, s.size * k), 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = s.red ? 'rgba(239,68,68,0.5)' : 'rgba(0,0,0,0.5)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(s.x - s.vx * 2.2, s.y - s.vy * 2.2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    if (dt < 900) requestAnimationFrame(frame);
    else c.remove();
  }
  requestAnimationFrame(frame);
}

// 游戏胜利：全场烟花
function playFireworks() {
  if (document.getElementById('fxFireworks')) return;
  const { c, ctx, W, H } = fxCanvas('fxFireworks');
  const colors = ['#f87171', '#fbbf24', '#34d399', '#60a5fa', '#c084fc', '#fb7185', '#ffffff'];
  const rockets = [];
  const parts = [];
  const t0 = performance.now();
  let nextRocket = 0;

  function boom(x, y) {
    const color = colors[Math.floor(Math.random() * colors.length)];
    const n = 34 + Math.floor(Math.random() * 18);
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n + Math.random() * 0.35;
      const sp = 1.6 + Math.random() * 4.6;
      parts.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: 620 + Math.random() * 520,
        size: 1.2 + Math.random() * 1.8,
        color: Math.random() < 0.25 ? '#ffffff' : color,
      });
    }
  }

  function frame(now) {
    const dt = now - t0;
    // 残影
    ctx.fillStyle = 'rgba(0,0,0,0.16)';
    ctx.fillRect(0, 0, W, H);

    // 发射火箭
    if (now > nextRocket && dt < 4200) {
      nextRocket = now + 230 + Math.random() * 200;
      rockets.push({
        x: W * (0.15 + Math.random() * 0.7),
        y: H + 10,
        vy: -(6.5 + Math.random() * 3),
        targetY: H * (0.18 + Math.random() * 0.3),
      });
    }

    // 火箭
    for (let i = rockets.length - 1; i >= 0; i--) {
      const r = rockets[i];
      r.y += r.vy;
      ctx.fillStyle = '#fde68a';
      ctx.beginPath();
      ctx.arc(r.x, r.y, 2, 0, Math.PI * 2);
      ctx.fill();
      if (r.y <= r.targetY) {
        boom(r.x, r.y);
        rockets.splice(i, 1);
      }
    }

    // 粒子
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.life -= 16;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.045;
      p.vx *= 0.985;
      p.vy *= 0.985;
      const k = Math.max(0, p.life / 900);
      ctx.globalAlpha = Math.min(1, k + 0.15);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (dt < 5200) requestAnimationFrame(frame);
    else c.remove();
  }
  requestAnimationFrame(frame);
}


/* ---------------- 小局嘲讽 ---------------- */
let lastMockAt = 0;

function showGoldMockText(m) {
  const el = document.createElement('div');
  el.className = 'mock-gold';
  el.innerHTML = `<div class="mock-gold-name">${escapeHtml(m.name || '')}</div>
    <div class="mock-gold-text">${escapeHtml(m.text || '就这啊')}</div>`;
  for (let i = 0; i < 14; i++) {
    const sp = document.createElement('i');
    sp.className = 'mock-spark';
    sp.style.setProperty('--x', (Math.random() * 340 - 170) + 'px');
    sp.style.setProperty('--y', (-50 - Math.random() * 130) + 'px');
    sp.style.animationDelay = (Math.random() * 0.35) + 's';
    el.appendChild(sp);
  }
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function showDragonLaugh(m) {
  const el = document.createElement('div');
  el.className = 'mock-dragon';
  el.innerHTML = `
    <div class="dragon-scene">
      <div class="dragon-horn l"></div>
      <div class="dragon-horn r"></div>
      <div class="dragon-body"></div>
      <div class="dragon-head">
        <div class="dragon-eye l"></div>
        <div class="dragon-eye r"></div>
        <div class="dragon-tear l"></div>
        <div class="dragon-tear r"></div>
        <div class="dragon-blush l"></div>
        <div class="dragon-blush r"></div>
        <div class="dragon-mouth"><div class="dragon-tongue"></div></div>
      </div>
    </div>
    <div class="mock-dragon-name">${escapeHtml(m.name || '')} 奶龙大笑</div>`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function checkMock() {
  const m = state && state.lastMock;
  if (!m || m.at === lastMockAt) return;
  lastMockAt = m.at;
  if (m.kind === 'dragon') showDragonLaugh(m);
  else showGoldMockText(m);
}

// 赢了这一小局：显示嘲讽栏（只有赢的那队能点）
if (typeof document !== 'undefined' && $('mockBar') && !$('mockBar').dataset.bound) {
  $('mockBar').dataset.bound = '1';
  $('mockBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'btnMockDragon') {
      send('mock', { kind: 'dragon' });
    } else if (btn.dataset.text) {
      send('mock', { kind: 'text', text: btn.dataset.text });
    }
  });
}

/* ---------------- 差 ---------------- */
let chaTick = null;

function updateCha() {
  const btn = $('btnCha');
  if (!btn) return;
  if (!state || state.phase !== 'PLAYING' || !state.canCha) {
    btn.hidden = true;
    return;
  }
  if (state.paused) { btn.hidden = true; return; }
  const left = CHA_WINDOW - (Date.now() - (state.lastPlayAt || 0));
  if (left <= 0) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.textContent = `差 ${(left / 1000).toFixed(1)}`;
}

function startChaTick() {
  if (chaTick) return;
  chaTick = setInterval(updateCha, 200);
}

$('btnCha')?.addEventListener('click', () => {
  $('btnCha').hidden = true;
  send('cha', {});
});

/* ---------------- 快捷语 ---------------- */
const QUICK_SAYS = [
  '就这啊',
  '快点啊，我等的花都谢了',
  '天上天下唯我独尊',
  '给你机会你不中用啊',
  '你的牌打得太好了',
  '不要走，决战到天亮',
  '不好意思，我先跑了',
  '手气不错啊',
  '这牌没法打了',
  '稳住，我们能赢',
  '出得漂亮',
  '该你啦',
  '我服了',
  '别磨叽',
  '好牌！',
  '😂 笑死',
  '🤣 乐',
  '😭 捂脸哭',
  '🤝 握个手',
  '🫳 摸摸头',
  '🙏 服了服了',
];

let lastChatAt = 0;

function initChat() {
  const grid = $('chatGrid');
  if (!grid) return;
  grid.innerHTML = '';
  for (const text of QUICK_SAYS) {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', () => {
      send('chat', { text });
      $('chatPanel').hidden = true;
    });
    grid.appendChild(b);
  }
}

function showBubble(seat, text) {
  if (!state) return;
  let target = null;
  let below = false;

  if (seat === state.mySeat) {
    target = $('myName') ? $('myName').parentElement : null;
  } else {
    const rel = relativeSeat(seat);
    const id = rel === 2 ? 'seat2' : rel === 1 ? 'seat1' : 'seat3';
    target = $(id);
    below = rel === 2;
  }
  if (!target) return;

  const rect = target.getBoundingClientRect();
  const b = document.createElement('div');
  b.className = 'bubble' + (below ? ' below' : '');
  b.textContent = text;
  b.style.left = (rect.left + rect.width / 2) + 'px';
  b.style.top = (below ? rect.bottom + 10 : rect.top - 34) + 'px';
  document.body.appendChild(b);
  setTimeout(() => b.remove(), 3200);
}

function checkChat() {
  const c = state && state.lastChat;
  if (!c || c.at === lastChatAt) return;
  lastChatAt = c.at;
  showBubble(c.seat, c.text);
}

$('btnReload')?.addEventListener('click', () => location.reload());

$('btnSay')?.addEventListener('click', () => { $('chatPanel').hidden = false; });
$('btnChatClose')?.addEventListener('click', () => { $('chatPanel').hidden = true; });

/* ---------------- 组队 ---------------- */
function renderTeam() {
  const panel = $('teamPanel');
  if (!state || state.phase !== 'TEAM') { panel.hidden = true; return; }
  panel.hidden = false;

  const done = state.teamPicksDone || [];
  const askers = state.teamAskers || [];
  const mine = done.includes(state.mySeat);

  if (mine) {
    $('teamSub').textContent = '已选择，等其他人…';
  } else if (askers.length) {
    const names = askers
      .map(s => (state.players.find(x => x.seat === s) || {}).name)
      .filter(Boolean);
    $('teamSub').textContent = `${names.join('、')} 邀请你组队，挑一个`;
  } else {
    $('teamSub').textContent = '选一个人，邀请他组队';
  }

  $('btnTeamSkip').hidden = mine;

  const others = state.players.filter(p => p.seat !== state.mySeat);
  $('teamList').innerHTML = others.map(p => {
    const picked = done.includes(p.seat);
    const invitedMe = askers.includes(p.seat);
    let txt;
    if (invitedMe && !mine) txt = '邀请你 · 点我接受';
    else if (mine) txt = picked ? '已选择' : '等待中';
    else txt = picked ? '已选择' : '点我邀请';

    const cls = invitedMe && !mine ? 'ask' : (picked ? 'done' : '');
    return `<div class="wind-item${invitedMe && !mine ? ' invited' : ''}" data-seat="${p.seat}" style="cursor:${mine ? 'default' : 'pointer'}">
      <div class="who">${escapeHtml(p.name)}</div>
      <div class="state ${cls}">${txt}</div>
    </div>`;
  }).join('');

  if (!mine) {
    $('teamList').querySelectorAll('.wind-item').forEach(el => {
      el.addEventListener('click', () => {
        send('team', { targetSeat: Number(el.dataset.seat) });
      });
    });
  }
}

$('btnTeamSkip')?.addEventListener('click', () => send('team', { skip: true }));

$('btnExit')?.addEventListener('click', () => {
  if (!confirm('确定退出房间吗？')) return;
  try { sessionStorage.removeItem('card_playerId'); } catch {}
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  setTimeout(() => location.reload(), 120);
});

/* ---------------- 给风 ---------------- */
let revealShownAt = 0;
let lastWindKey = 0;
let windTick = null;

function renderWind() {
  const panel = $('windPanel');
  if (!state) { panel.hidden = true; return; }

  const gw = state.giveWind;
  const cs = state.chooseState;
  const rv = state.lastReveal;

  // 揭晓结果
  if (!gw && !cs && rv && rv.at !== revealShownAt) {
    revealShownAt = rv.at;
    panel.hidden = false;
    $('windTitle').textContent = '给风结果';
    $('windSub').textContent = rv.result;
    $('windTarget').innerHTML = '';
    $('windList').innerHTML = rv.items.map(it => `
      <div class="wind-item">
        <div class="who">${escapeHtml(it.name)}
          <span class="tag ${it.isMate ? 'mate' : 'opp'}">${it.isMate ? '队友' : '对手'}</span>
        </div>
        <div class="state done">${escapeHtml(it.text)}</div>
      </div>`).join('');
    $('windTimer').textContent = '';
    $('windActions').hidden = true;
    $('windChoose').hidden = true;
    $('btnWindClose').hidden = false;
    return;
  }

  if (!gw && !cs) { panel.hidden = true; return; }

  panel.hidden = false;
  $('btnWindClose').hidden = true;

  // 两名对手决定谁出
  if (cs) {
    $('windTitle').textContent = '谁 出';
    $('windSub').textContent = '你们俩都管住了，谁先出？';
    $('windTarget').innerHTML = '';
    $('windList').innerHTML = '';
    $('windTimer').textContent = '';
    $('windActions').hidden = true;

    const mine = cs.candidates.includes(state.mySeat);
    $('windChoose').hidden = !mine;
    if (mine) {
      const picked = cs.picks.includes(state.mySeat);
      $('btnChooseMe').hidden = picked;
      $('btnChooseNot').hidden = picked;
      if (picked) $('windTimer').textContent = '已选择，等对方…';
    }
    return;
  }

  // 给风：队友默认接风，只有对手要选
  const trigger = state.players.find(p => p.seat === gw.triggerSeat);
  const mateSeat = (gw.mateSeat !== undefined)
    ? gw.mateSeat
    : [0, 1, 2, 3].find(s => s !== gw.triggerSeat && (s % 2) !== (gw.triggerSeat % 2));
  const mateP = state.players.find(p => p.seat === mateSeat);
  const mateName = mateP ? mateP.name : '队友';

  const round = gw.round || 1;
  $('windTitle').textContent = round === 1 ? '给 风 · 第一轮' : '给 风 · 第二轮';
  $('windSub').textContent = round === 1
    ? `${trigger ? trigger.name : '?'} 出完了，风给 ${mateName}；先问有没有人差`
    : `没人差，${gw.seats.length} 个对手决定管不管`;
  $('windTarget').innerHTML = '';
  for (const c of gw.targetCards) $('windTarget').appendChild(makeCard(c, true));

  $('windList').innerHTML = gw.seats.map(s => {
    const p = state.players.find(x => x.seat === s);
    const done = gw.submitted.includes(s);
    return `<div class="wind-item">
      <div class="who">${escapeHtml(p ? p.name : '?')}
        <span class="tag opp">对手</span>
      </div>
      <div class="state ${done ? 'done' : ''}">${done ? '已选择' : '犹豫中…'}</div>
    </div>`;
  }).join('');

  const meIn = gw.seats.includes(state.mySeat);     // 我在不在「对手」名单里
  const iAmMate = mateSeat === state.mySeat;         // 我是接风的队友
  const chosen = !!gw.myChoice;
  $('windChoose').hidden = true;

  // 每次新的给风/新一轮提醒一下，免得漏看
  const windKey = gw.endsAt + ':' + round;
  if (windKey !== lastWindKey) {
    lastWindKey = windKey;
    if (round === 1) {
      if (meIn && gw.canChaWind) toast('给风第一轮：有没有差？', 2200);
      else if (iAmMate) toast(`风给你（${mateName}），先看有没有人差`, 2200);
    } else {
      if (meIn) toast('给风第二轮：你可以管，也可以不管', 2200);
      else if (iAmMate) toast(`风给你（${mateName}），等对手决定`, 2200);
    }
  }

  if (meIn && !chosen) {
    $('windActions').hidden = false;
    $('btnWindCha').hidden = !gw.canChaWind;
    $('btnWindPass').textContent = round === 1 ? '不差' : '不管';
    $('btnWindPlay').hidden = round === 1;
    $('btnWindPlay').disabled = selected.size === 0;
    const left = Math.max(0, Math.ceil((gw.endsAt - Date.now()) / 1000));
    $('windTimer').textContent = state.paused ? '暂停中' : left + 's';
  } else {
    $('windActions').hidden = true;
    $('windTimer').textContent = meIn
      ? '已选择，等其他人…'
      : (iAmMate ? '风给你，等对手决定' : '');
  }
}

function startWindTick() {
  if (windTick) return;
  windTick = setInterval(() => {
    if (!state) return;
    if (state.phase === 'GIVE_WIND' && state.giveWind) {
      const meIn = state.giveWind.seats.includes(state.mySeat);
      if (meIn && !state.giveWind.myChoice) {
        const left = Math.max(0, Math.ceil((state.giveWind.endsAt - Date.now()) / 1000));
        $('windTimer').textContent = left + 's';
      }
    }
  }, 300);
}

$('btnWindPass')?.addEventListener('click', () => send('wind', { action: 'pass' }));
$('btnWindCha')?.addEventListener('click', () => send('wind', { action: 'cha' }));
$('btnWindPlay')?.addEventListener('click', () => {
  if (selected.size === 0) return;
  send('wind', { action: 'play', cardIds: [...selected], asMap });
});
$('btnChooseMe')?.addEventListener('click', () => send('choose', { choice: 'me' }));
$('btnChooseNot')?.addEventListener('click', () => send('choose', { choice: 'not' }));
$('btnWindClose')?.addEventListener('click', () => { $('windPanel').hidden = true; });

/* ---------------- 立棍声明 ---------------- */
function renderDeclare() {
  const panel = $('declare');
  if (!state || state.phase !== 'DECLARE') { panel.hidden = true; declareAutoSent = false; return; }

  // 队友申请立棍、等我点头时，这个弹窗先躲开，别把同意按钮压住
  const sr = (state.stickRequests || []).find(r => r.mateSeat === state.mySeat);
  if (sr && sr.mateSeat === state.mySeat) { panel.hidden = true; return; }

  const myChoice = state.declare ? state.declare[state.mySeat] : 'PENDING';
  const chosen = myChoice !== 'PENDING';

  // 已经表过态：整个弹窗收起来
  if (chosen) { panel.hidden = true; return; }

  panel.hidden = false;

  const stickers = state.stickSeats || [];
  const names = stickers.map(s => {
    const p = state.players.find(x => x.seat === s);
    return p ? p.name : `座位${s}`;
  });
  $('declareStatus').textContent = names.length
    ? `已立棍：${names.join('、')}`
    : '还没人立棍';
}

function startDeclareTick() {
  if (declareTick) return;
  updateDeclareTimer();
  declareTick = setInterval(updateDeclareTimer, 250);
}

function stopDeclareTick() {
  if (declareTick) { clearInterval(declareTick); declareTick = null; }
}

function updateDeclareTimer() {
  if (!state || state.phase !== 'DECLARE') { stopDeclareTick(); return; }
  const left = Math.max(0, Math.ceil((state.declareEndsAt - Date.now()) / 1000));
  $('declareTimer').textContent = left;
  $('declareTimer').style.color = left <= 10 ? '#f87171' : '#fbbf24';

  // 倒计时归零还没选：自动放弃，别让全桌干等系统超时
  if (left <= 0) {
    const myChoice = state.declare ? state.declare[state.mySeat] : 'PENDING';
    if (myChoice === 'PENDING' && !declareAutoSent) {
      declareAutoSent = true;
      send('declare', { want: false });
    }
  }
}

$('btnStick')?.addEventListener('click', () => { $('declare').hidden = true; send('declare', { want: true }); toast('已申请立棍，等你队友点头', 2200); });
$('btnNoStick')?.addEventListener('click', () => { $('declare').hidden = true; send('declare', { want: false }); });

/* ---------------- 手牌交互 ---------------- */
function isPaused() {
  if (!state) return false;
  const canPause = state.phase !== 'WAITING' && state.phase !== 'GAME_OVER';
  return !!state.paused && canPause;
}

function canInteract() {
  if (!state) return false;
  if (isPaused()) return false;
  if (state.phase === 'PLAYING') return state.turn === state.mySeat;
  if (state.phase === 'GIVE_WIND' && state.giveWind) {
    const gw = state.giveWind;
    return gw.seats.includes(state.mySeat) && !gw.myChoice;
  }
  return false;
}

function onCardClick(card) {
  if (!canInteract()) return;
  if (card.joker) {
    selected.add(card.id);
    openPicker(card);
    renderHand();
    updateButtons();
    return;
  }
  if (selected.has(card.id)) selected.delete(card.id);
  else selected.add(card.id);
  renderHand();
  updateButtons();
  renderWind();
}

function updateButtons() {
  if (!state) return;
  const isMyTurn = canInteract();
  const jokersOk = [...selected].every(id => {
    const c = state.myHand.find(x => x.id === id);
    return !c || !c.joker || asMap[id];
  });
  const p = isPaused();
  $('btnPlay').disabled = !isMyTurn || selected.size === 0 || !jokersOk || p;
  $('btnPass').disabled = !isMyTurn || !state.lastPlay || state.lastPlay.seat === state.mySeat || p;
}

function openPicker(card) {
  pickerTarget = card.id;
  const grid = $('pickerGrid');
  grid.innerHTML = '';
  for (let v = 3; v <= 15; v++) {
    const btn = document.createElement('button');
    btn.textContent = VALUE_TO_LABEL[v];
    if (v === state.currentLevel) btn.classList.add('lv');
    btn.addEventListener('click', () => {
      asMap[card.id] = v;
      $('picker').hidden = true;
      pickerTarget = null;
      renderHand();
      updateButtons();
      renderWind();
    });
    grid.appendChild(btn);
  }
  $('picker').hidden = false;
}

$('pickerCancel')?.addEventListener('click', () => {
  $('picker').hidden = true;
  if (pickerTarget) selected.delete(pickerTarget);
  pickerTarget = null;
  renderHand();
  updateButtons();
});

/* ---------------- 拖拽排序 ---------------- */
const handEl = $('hand');

handEl.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.card');
  if (!el || !el.dataset.id) return;
  drag = {
    id: Number(el.dataset.id),
    startX: e.clientX,
    startY: e.clientY,
    moved: false,
    el,
  };
});

handEl.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.moved && Math.hypot(dx, dy) < 10) return;

  // 拖动过程中只改视觉，不动 DOM，避免每帧重建造成卡顿
  if (!drag.moved) {
    drag.moved = true;
    drag.el.classList.add('dragging');
  }
  drag.lastX = e.clientX;
  drag.el.style.transform = `translate(${dx}px, -22px) scale(1.06)`;
});

function endDrag(e) {
  if (!drag) return;

  if (!drag.moved) {
    const card = state.myHand.find(c => c.id === drag.id);
    if (card) onCardClick(card);
    drag = null;
    return;
  }

  // 松手时才真正重排
  const x = (e && e.clientX) || drag.lastX || drag.startX;
  const others = [...handEl.querySelectorAll('.card')].filter(el => el !== drag.el);
  let insertAt = others.length;
  for (let i = 0; i < others.length; i++) {
    const r = others[i].getBoundingClientRect();
    if (x < r.left + r.width / 2) { insertAt = i; break; }
  }

  const from = handOrder.indexOf(drag.id);
  if (from >= 0) {
    handOrder.splice(from, 1);
    handOrder.splice(Math.min(insertAt, handOrder.length), 0, drag.id);
  }

  drag.el.style.transform = '';
  drag.el.classList.remove('dragging');
  drag = null;
  renderHand();
}

handEl.addEventListener('pointerup', endDrag);
handEl.addEventListener('pointercancel', endDrag);
handEl.addEventListener('pointerleave', () => { if (drag && !drag.moved) {} });

/* ---------------- 按钮 ---------------- */
$('btnPlay')?.addEventListener('click', () => {
  if (!state || selected.size === 0) return;
  $('btnPlay').disabled = true;
  $('btnPlay').textContent = '发送中…';
  send('play', { cardIds: [...selected], asMap });
});

$('btnPass')?.addEventListener('click', () => send('pass', {}));
$('btnNext')?.addEventListener('click', () => send('nextRound', {}));

$('btnSort')?.addEventListener('click', () => {
  if (!state) return;
  handOrder = defaultSort(state.myHand).map(c => c.id);
  renderHand();
  toast('已整理');
});

$('btnLog')?.addEventListener('click', () => { $('logPanel').hidden = false; });
$('btnLogClose')?.addEventListener('click', () => { $('logPanel').hidden = true; });

$('btnRules')?.addEventListener('click', () => { $('rulesPanel').hidden = false; });
$('btnRulesClose')?.addEventListener('click', () => { $('rulesPanel').hidden = true; });

/* ---------------- 工具 ---------------- */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}

function toast(text, ms = 2200) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

let pcSeat = -1;

function openProfile(seat, anchor) {
  const p = state && state.players.find(x => x.seat === seat);
  if (!p) return;
  pcSeat = seat;
  $('pcName').textContent = p.name;
  $('pcReal').textContent = (p.realName && p.realName !== p.name) ? `真名：${p.realName}` : '（没填真名）';
  const card = $('profileCard');
  card.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = 168;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  card.style.left = left + 'px';
  card.style.top = (r.bottom + 8) + 'px';
}

$('pcLike')?.addEventListener('click', () => {
  if (pcSeat >= 0) send('react', { targetSeat: pcSeat, kind: 'like' });
  $('profileCard').hidden = true;
});
$('pcEgg')?.addEventListener('click', () => {
  if (pcSeat >= 0) throwEgg(pcSeat);
  $('profileCard').hidden = true;
});
$('pcShield')?.addEventListener('click', () => {
  if (pcSeat >= 0) send('shield', { targetSeat: pcSeat });
  $('profileCard').hidden = true;
});

document.addEventListener('pointerdown', (e) => {
  const card = $('profileCard');
  if (!card || card.hidden) return;
  if (card.contains(e.target)) return;
  if (e.target.closest && e.target.closest('.avatar')) return;
  card.hidden = true;
}, true);

let lastReactAt = 0;


let lastWindFxAt = 0;

function seatElOf(seat) {
  if (!state) return null;
  const rel = relativeSeat(seat);
  if (rel === 0) return $('myName') ? $('myName').parentElement : null;
  return $(rel === 2 ? 'seat2' : rel === 1 ? 'seat1' : 'seat3');
}

function playWindFx(fx) {
  if (!fx || !state) return;
  const a = seatElOf(fx.from);
  const b = seatElOf(fx.to);
  if (!b) return;

  if (fx.stolen) {
    b.classList.add('wind-stolen');
    setTimeout(() => b.classList.remove('wind-stolen'), 1000);
    toast('风被抢走了！', 1600);
    return;
  }

  if (!a) return;

  const ra = a.getBoundingClientRect();
  const rb = b.getBoundingClientRect();
  const x1 = ra.left + ra.width / 2, y1 = ra.top + ra.height / 2;
  const x2 = rb.left + rb.width / 2, y2 = rb.top + rb.height / 2;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'wind-svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const cx = (x1 + x2) / 2;
  const cy = Math.min(y1, y2) - 70;
  path.setAttribute('d', `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`);
  svg.appendChild(path);
  document.body.appendChild(svg);

  try {
    const len = path.getTotalLength();
    for (let i = 0; i < 5; i++) {
      const pt = path.getPointAtLength((len * (i + 1)) / 6);
      const leaf = document.createElement('div');
      leaf.className = 'wind-leaf';
      leaf.textContent = '🍃';
      leaf.style.left = pt.x + 'px';
      leaf.style.top = pt.y + 'px';
      leaf.style.animationDelay = (i * 0.08) + 's';
      document.body.appendChild(leaf);
      setTimeout(() => leaf.remove(), 1600);
    }
  } catch (e) {}

  b.classList.add('wind-hit');
  setTimeout(() => b.classList.remove('wind-hit'), 1000);
  setTimeout(() => svg.remove(), 1200);
}

function seatEle(seat) {
  const rel = relativeSeat(seat);
  if (rel === 0) return $('myName') ? $('myName').parentElement : null;
  return $(rel === 2 ? 'seat2' : rel === 1 ? 'seat1' : 'seat3');
}

function showReact(r) {
  if (!r || !state) return;
  const target = seatEle(r.to);
  if (!target) return;

  if (r.type === 'like') {
    const rect = target.getBoundingClientRect();
    const span = document.createElement('div');
    span.className = 'react-pop';
    span.textContent = '👍';
    span.style.left = (rect.left + rect.width / 2) + 'px';
    span.style.top = (rect.top + 6) + 'px';
    document.body.appendChild(span);
    setTimeout(() => span.remove(), 1400);
    return;
  }

  // 扔鸡蛋：从扔的人飞出去，砸中目标后破裂（有护盾则弹回扔蛋的人）
  const from = seatEle(r.from) || target;
  const a = from.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  const x1 = a.left + a.width / 2, y1 = a.top + a.height / 2;
  const x2 = b.left + b.width / 2, y2 = b.top + b.height / 2;

  function flyEgg(fx, fy, tx, ty, cls, onDone) {
    const egg = document.createElement('div');
    egg.className = 'egg-fly' + (cls ? ' ' + cls : '');
    egg.textContent = '🥚';
    egg.style.left = fx + 'px';
    egg.style.top = fy + 'px';
    egg.style.setProperty('--dx', (tx - fx) + 'px');
    egg.style.setProperty('--dy', (ty - fy) + 'px');
    document.body.appendChild(egg);
    setTimeout(() => {
      egg.remove();
      if (onDone) onDone();
    }, 640);
  }

  if (r.reflected) {
    // 先飞向被护盾保护的人 → 弹回扔蛋的人
    flyEgg(x1, y1, x2, y2, '', () => {
      splatAt(x2, y2);
      showBounceLabel(x2, y2);
      flyEgg(x2, y2, x1, y1, 'egg-back', () => {
        splatAt(x1, y1);
        from.classList && from.classList.add('egg-hit');
        setTimeout(() => from.classList && from.classList.remove('egg-hit'), 700);
      });
    });
    return;
  }

  flyEgg(x1, y1, x2, y2, '', () => {
    splatAt(x2, y2);
    target.classList.add('egg-hit');
    setTimeout(() => target.classList.remove('egg-hit'), 700);
  });
}

function showBounceLabel(x, y) {
  const el = document.createElement('div');
  el.className = 'bounce-label';
  el.textContent = '反弹';
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 900);
}

function splatAt(x, y) {
  const s = document.createElement('div');
  s.className = 'egg-splat';
  s.style.left = x + 'px';
  s.style.top = y + 'px';

  // 冲击环
  const ring = document.createElement('div');
  ring.className = 'egg-ring';
  s.appendChild(ring);

  // 蛋液飞溅（10 滴）
  for (let i = 0; i < 10; i++) {
    const d = document.createElement('i');
    d.className = 'goo';
    const a = (Math.PI * 2 * i) / 10;
    const r = 26 + (i % 3) * 12;
    d.style.setProperty('--tx', Math.round(Math.cos(a) * r) + 'px');
    d.style.setProperty('--ty', Math.round(Math.sin(a) * r) + 'px');
    s.appendChild(d);
  }

  // 蛋壳碎片
  for (let i = 0; i < 6; i++) {
    const sh = document.createElement('i');
    sh.className = 'shell';
    const a = (Math.PI * 2 * i) / 6 + Math.random() * 0.5;
    sh.style.setProperty('--tx', Math.round(Math.cos(a) * (30 + Math.random() * 18)) + 'px');
    sh.style.setProperty('--ty', Math.round(Math.sin(a) * 22 - 14) + 'px');
    s.appendChild(sh);
  }

  document.body.appendChild(s);
  setTimeout(() => s.remove(), 950);
}

/* ---------------- 狂暴模式 ---------------- */
let eggTimes = [];
let rageUntil = 0;
let rageTimer = null;

function isRageMode() {
  return Date.now() < rageUntil;
}

function isOpponentSeat(seat) {
  if (!state) return false;
  const tm = state.teamMap || {};
  const mine = tm[state.mySeat] !== undefined ? tm[state.mySeat] : state.mySeat % 2;
  const his = tm[seat] !== undefined ? tm[seat] : seat % 2;
  return mine !== his;
}

function rageEnd() {
  rageUntil = 0;
  if ($('rageOverlay')) $('rageOverlay').hidden = true;
}

function rageOn() {
  rageUntil = Date.now() + 5000;
  if ($('rageOverlay')) $('rageOverlay').hidden = false;
  toast('🔥 狂暴模式！5 秒内点对方头像直接扔鸡蛋', 2000);
  if (rageTimer) clearTimeout(rageTimer);
  rageTimer = setTimeout(rageEnd, 5000);
}

function throwEgg(targetSeat) {
  const now = Date.now();
  eggTimes = eggTimes.filter(t => now - t < 10000);
  eggTimes.push(now);
  send('react', { targetSeat, kind: 'egg' });

  if (eggTimes.length >= 5) {
    if (!isRageMode()) {
      rageOn();
    } else {
      // 狂暴期间继续扔，续上 5 秒
      rageUntil = now + 5000;
      if (rageTimer) clearTimeout(rageTimer);
      rageTimer = setTimeout(rageEnd, 5000);
    }
  }
}

/* ---------------- 护盾视觉 ---------------- */
function refreshShieldFx() {
  if (!state) return;
  const now = Date.now();
  const sh = state.shields || {};

  for (const p of state.players) {
    if (p.seat === state.mySeat) continue;
    const el = seatEle(p.seat);
    if (!el) continue;
    el.classList.toggle('shielded', !!sh[p.seat] && sh[p.seat] > now);
  }

  const mine = !!sh[state.mySeat] && sh[state.mySeat] > now;
  const ov = $('shieldOverlay');
  if (ov) ov.hidden = !mine;
}
setInterval(refreshShieldFx, 250);

/* ---------------- 上牌 ---------------- */
$('cutRange')?.addEventListener('input', () => {
  $('cutVal').textContent = '切在第 ' + $('cutRange').value + ' 张';
});
$('cutOk')?.addEventListener('click', () => {
  $('cutBox').hidden = true;
  const idx = Number($('cutRange').value) || 27;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'cut', data: { index: idx } }));
});

/* ---------------- 立棍确认 ---------------- */
$('stickYes')?.addEventListener('click', () => {
  $('stickBox').hidden = true;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'answerStick', data: { agree: true } }));
});
$('stickNo')?.addEventListener('click', () => {
  $('stickBox').hidden = true;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'answerStick', data: { agree: false } }));
});

/* ---------------- 暂停 ---------------- */
$('btnPause')?.addEventListener('click', () => {
  if (!state) return;
  send(state.paused ? 'resume' : 'pause', {});
});

/* ---------------- 退出房间 ---------------- */
let leaveStep = 'first';   // first = 第一次问，confirmDismiss = 解散二次确认

function openLeaveBox() {
  leaveStep = 'first';
  $('leaveTitle').textContent = '要离开房间吗？';
  $('leaveSub').innerHTML = '只是你自己走，其他人留在房间里继续。<br>想让所有人都退出，点「解散房间」。';
  $('leaveNo').textContent = '再想想';
  $('leaveSolo').hidden = false;
  $('leaveSolo').textContent = '仅自己退出';
  $('leaveAll').textContent = '解散房间';
  $('leaveBox').hidden = false;
}

function backToLogin(msg) {
  myId = null;
  try { sessionStorage.removeItem('card_playerId'); } catch {}
  if (ws) { ws.onclose = null; try { ws.close(); } catch (e) {} ws = null; }
  $('game').hidden = true;
  $('login').hidden = false;
  if (msg) toast(msg, 3000);
}

$('btnExit')?.addEventListener('click', openLeaveBox);
$('btnExit2')?.addEventListener('click', openLeaveBox);

$('leaveNo')?.addEventListener('click', () => {
  // 二次确认阶段点取消 → 退回第一屏
  if (leaveStep === 'confirmDismiss') { openLeaveBox(); return; }
  $('leaveBox').hidden = true;
});

$('leaveSolo')?.addEventListener('click', () => {
  $('leaveBox').hidden = true;
  if (ws && ws.readyState === 1) {
    // 先摘掉重连回调，免得服务端关连接时又被自动连回去
    ws.onclose = null;
    ws.send(JSON.stringify({ type: 'leave', data: {} }));
  }
  setTimeout(() => backToLogin('你已退出房间，其他人还在里面'), 400);
});

$('leaveAll')?.addEventListener('click', () => {
  if (leaveStep === 'first') {
    leaveStep = 'confirmDismiss';
    $('leaveTitle').textContent = '确定解散整个房间？';
    $('leaveSub').innerHTML = '<b>房间里所有人都会被踢出去</b>，牌局作废，大家都要重新进房间。';
    $('leaveNo').textContent = '取消';
    $('leaveSolo').hidden = true;
    $('leaveAll').textContent = '确定解散';
    return;
  }
  $('leaveBox').hidden = true;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'dismiss', data: {} }));
});

/* ---------------- 登录 ---------------- */
$('btnJoin')?.addEventListener('click', () => {
  myRoom = ($('inRoom').value || 'main').trim() || 'main';
  myName = ($('inName').value || '').trim() || ('玩家' + Math.floor(Math.random() * 90 + 10));
  myRealName = ($('inReal').value || '').trim() || myName;
  try { localStorage.setItem('card_real', myRealName); } catch {}
  connect();
});

$('inName')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnJoin').click(); });

(function init() {
  const savedName = localStorage.getItem('card_name');
  if (savedName) $('inName').value = savedName;
  const savedReal = localStorage.getItem('card_real');
  if (savedReal) $('inReal').value = savedReal;
  const savedRoom = localStorage.getItem('card_room');
  if (savedRoom) $('inRoom').value = savedRoom;

  // 链接直进房间：?room=main&name=小明
  const params = new URLSearchParams(location.search);
  if (params.get('room')) $('inRoom').value = params.get('room');
  if (params.get('name')) {
    myName = params.get('name').slice(0, 12);
    myRoom = (params.get('room') || 'main').slice(0, 20);
    connect();
    return;
  }

  // 刷新页面自动重连（同一标签页）
  const sid = sessionStorage.getItem('card_playerId');
  if (sid && savedRoom && savedName) {
    myId = sid;
    myRoom = savedRoom;
    myName = savedName;
    connect();
  }
})();

startChaTick();
startWindTick();
initChat();
