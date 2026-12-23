// Funny Card — ป๊อกเด้งออนไลน์ เล่นพร้อมกันได้หลายโต๊ะ (Socket.IO namespace /card)
// ผู้จัด: /card-host.html (ต้องล็อกอิน)  •  ผู้เล่น: /card.html?pin=xxxxxx
const crypto = require('crypto');

module.exports = function cards({ app, io, userFromCookie, pinTaken }) {
  const nsp = io.of('/card');
  /** @type {Map<string, any>} */
  const rooms = new Map();
  const ROOM_TTL_MS = 8 * 3600e3;
  const token = () => crypto.randomBytes(16).toString('hex');
  const newPin = () => { let p; do { p = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(p) || pinTaken(p)); return p; };
  const cleanName = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
  const int = (v, lo, hi, d) => { const n = parseInt(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

  /* ---------- ไพ่ & กติกา ---------- */
  function deck(n) {
    const d = [];
    for (let k = 0; k < n; k++) for (let s = 0; s < 4; s++) for (let r = 1; r <= 13; r++) d.push({ r, s });
    for (let i = d.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
    return d;
  }
  function evalHand(h, sp = true) {
    const n = h.length, pts = h.reduce((a, c) => a + (c.r >= 10 ? 0 : c.r), 0) % 10, same = n > 0 && h.every(c => c.s === h[0].s);
    if (n < 3) {
      const pok = n === 2 && pts >= 8, deng = n === 2 && (same || h[0].r === h[1].r) ? 2 : 1;
      return { pts, deng, pok, tier: pok ? 9 : 1, sub: pts, lab: (pok ? 'ป๊อก ' + pts : pts + ' แต้ม') + (deng > 1 ? ' · 2 เด้ง' : '') };
    }
    const rs = h.map(c => c.r).sort((a, b) => a - b);
    if (sp) {
      if (rs[0] === rs[2]) return { pts, deng: 5, tier: 8, sub: rs[0] === 1 ? 14 : rs[0], lab: 'ตอง · 5 เด้ง', sp: 'ตอง' };
      const str = (rs[1] === rs[0] + 1 && rs[2] === rs[1] + 1) || (rs[0] === 1 && rs[1] === 12 && rs[2] === 13);
      const top = rs[0] === 1 && rs[1] === 12 ? 14 : rs[2];
      if (str && same) return { pts, deng: 5, tier: 7, sub: top, lab: 'สเตรทฟลัช · 5 เด้ง', sp: 'สเตรทฟลัช' };
      if (str) return { pts, deng: 3, tier: 6, sub: top, lab: 'เรียง · 3 เด้ง', sp: 'เรียง' };
      if (rs[0] >= 11) return { pts, deng: 3, tier: 5, sub: 0, lab: 'เซียน · 3 เด้ง', sp: 'เซียน' };
    }
    return { pts, deng: same ? 3 : 1, tier: 1, sub: pts, lab: pts + ' แต้ม' + (same ? ' · 3 เด้ง' : '') };
  }
  const cmp = (a, b) => a.tier !== b.tier ? Math.sign(a.tier - b.tier) : Math.sign(a.sub - b.sub);
  const plain = cs => cs.map(({ r, s }) => ({ r, s }));

  /* ---------- ตั้งค่า ---------- */
  function cleanSet(b = {}, old = {}) {
    const o = { ...{ start: 1000, bets: [10, 20, 50, 100], betMode: 'choose', fixed: 20, dt: 20, per: 12, dealerMode: 'host', auto: true, rot: true, sp: true, rounds: 10, autoNext: false }, ...old };
    if (b.start !== undefined) o.start = int(b.start, 0, 1e7, 1000);
    if (b.bets !== undefined) { const a = String(Array.isArray(b.bets) ? b.bets.join(',') : b.bets).split(/[ ,]+/).map(Number).filter(x => Number.isInteger(x) && x > 0 && x <= 1e6); o.bets = [...new Set(a)].slice(0, 6); if (!o.bets.length) o.bets = [10]; }
    if (b.betMode !== undefined) o.betMode = ['fixed', 'none'].includes(b.betMode) ? b.betMode : 'choose';
    if (b.rounds !== undefined) o.rounds = int(b.rounds, 0, 200, 10);
    if (b.fixed !== undefined) o.fixed = int(b.fixed, 1, 1e6, 20);
    if (b.dt !== undefined) o.dt = int(b.dt, 0, 120, 20);
    if (b.per !== undefined) o.per = int(b.per, 2, 17, 12);
    if (b.dealerMode !== undefined) o.dealerMode = b.dealerMode === 'player' ? 'player' : 'host';
    for (const k of ['auto', 'rot', 'sp', 'autoNext']) if (b[k] !== undefined) o[k] = !!b[k];
    return o;
  }

  /* ---------- ห้อง / โต๊ะ ---------- */
  const online = room => [...room.players.values()].filter(p => p.connected);
  const atTable = (room, no) => [...room.players.values()].filter(p => p.table === no);
  const newTable = no => ({ no, dealer: 'host', ph: 'idle', deck: [], hands: new Map(), dh: [], dAct: '', tEnd: 0, timer: null, botT: null, dDelta: 0, showAt: 0 });
  const pname = (room, id) => id === 'host' ? (room.tables.length > 1 || room.set.auto ? '🤖 เจ้ามือระบบ' : 'ผู้จัด') : (room.players.get(id) || {}).name || '?';
  const hostManual = (room, t) => t.dealer === 'host' && room.tables.length === 1 && !room.set.auto;
  function ensureTables(room) {
    const per = room.set.per, on = online(room);
    const need = Math.max(1, Math.ceil(on.length / per));
    while (room.tables.length < need) room.tables.push(newTable(room.tables.length + 1));
    for (const p of on) {
      if (p.table && room.tables[p.table - 1]) continue;
      const sizes = room.tables.map(t => atTable(room, t.no).filter(x => x.connected).length);
      let best = 0; sizes.forEach((s, i) => { if (s < sizes[best]) best = i; });
      if (sizes[best] >= per) { room.tables.push(newTable(room.tables.length + 1)); best = room.tables.length - 1; }
      p.table = best + 1;
    }
  }
  function shuffleTables(room) {
    const on = online(room); for (let i = on.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [on[i], on[j]] = [on[j], on[i]]; }
    for (const p of room.players.values()) p.table = 0;
    const n = Math.max(1, Math.ceil(on.length / room.set.per));
    room.tables.forEach(t => clearTimers(t));
    room.tables = Array.from({ length: n }, (_, i) => newTable(i + 1));
    on.forEach((p, i) => p.table = (i % n) + 1);
  }
  function pickDealer(room, t) {
    if (room.set.dealerMode !== 'player') { t.dealer = 'host'; return; }
    const seat = atTable(room, t.no).filter(p => p.connected);
    const cur = room.players.get(t.dealer);
    if (cur && cur.connected && cur.table === t.no) return;
    t.dealer = seat.length >= 2 ? seat[crypto.randomInt(seat.length)].id : 'host';
  }
  function rotateDealer(room, t) {
    if (room.set.dealerMode !== 'player' || !room.set.rot) return;
    const seat = atTable(room, t.no).filter(p => p.connected).sort((a, b) => a.joinedAt - b.joinedAt);
    if (seat.length < 2) { t.dealer = 'host'; return; }
    const i = seat.findIndex(p => p.id === t.dealer);
    t.dealer = seat[(i + 1) % seat.length].id;
  }
  const clearTimers = t => { clearTimeout(t.timer); clearTimeout(t.botT); t.timer = t.botT = null; t.tEnd = 0; };
  function setTimer(room, t, fn, extraMs = 0) {
    clearTimeout(t.timer); t.timer = null; t.tEnd = 0;
    if (!room.set.dt) return;
    t.tEnd = Date.now() + room.set.dt * 1000 + extraMs;
    t.timer = setTimeout(() => { t.timer = null; t.tEnd = 0; fn(); }, room.set.dt * 1000 + extraMs);
  }

  /* ---------- รอบการเล่น ---------- */
  const NOBET = 10; // โหมดไม่มีเดิมพัน: ชนะได้ 10 × เด้ง ไม่หักแต้มเมื่อแพ้
  const isFinal = room => room.set.rounds > 0 && room.round >= room.set.rounds;
  function toLB(room) {
    clearTimeout(room.lbT); clearTimeout(room.nextT); room.nextAt = 0;
    room.phase = isFinal(room) ? 'final' : 'lb';
    if (room.phase === 'lb' && room.set.autoNext) { room.nextAt = Date.now() + 10000; room.nextT = setTimeout(() => { if (room.phase === 'lb') startRound(room); }, 10000); }
    touch(room);
  }
  function startRound(room) {
    clearTimeout(room.nextT); room.nextAt = 0;
    if (isFinal(room)) return false;
    ensureTables(room);
    room.round++; room.phase = 'round'; room.allShown = false; clearTimeout(room.lbT);
    room.prevRank = ranked(room).map(p => p.id); room.last = {}; room.roundFeed = [];
    for (const t of room.tables) {
      clearTimers(t); pickDealer(room, t);
      t.hands = new Map(); t.dh = []; t.dAct = ''; t.dDelta = 0; t.showAt = 0;
      const ps = atTable(room, t.no).filter(p => p.connected && p.id !== t.dealer);
      if (!ps.length) { t.ph = 'idle'; continue; }
      const mode = room.set.betMode, fixed = mode !== 'choose';
      for (const p of ps) t.hands.set(p.id, { c: [], bet: mode === 'none' ? 0 : mode === 'fixed' ? room.set.fixed : room.set.bets[0], bt: fixed, act: '', res: '', delta: 0 });
      t.ph = 'bet';
      if (fixed) deal(room, t); else setTimer(room, t, () => deal(room, t));
    }
    if (room.tables.every(t => t.ph === 'idle')) { room.round--; room.phase = 'lobby'; return false; }
    touch(room); return true;
  }
  function deal(room, t) {
    if (t.ph !== 'bet' || !t.hands.size) return;
    clearTimers(t);
    const ids = [...t.hands.keys()];
    t.deck = deck(Math.ceil((ids.length + 1) * 3 / 52));
    for (let r = 0; r < 2; r++) { for (const id of ids) t.hands.get(id).c.push(t.deck.pop()); t.dh.push(t.deck.pop()); }
    const sp = room.set.sp;
    for (const h of t.hands.values()) { h.bt = true; if (evalHand(h.c, sp).pok) h.act = 'pok'; }
    t.ph = 'play'; t.dealtAt = Date.now();
    if (evalHand(t.dh, sp).pok) { t.dAct = 'pok'; touch(room, t); t.botT = setTimeout(() => show(room, t), 1800); return; }
    if ([...t.hands.values()].every(h => h.act)) { touch(room, t); t.botT = setTimeout(() => dealerTurn(room, t), 1500); return; }
    setTimer(room, t, () => { for (const h of t.hands.values()) if (!h.act) h.act = 'stand'; dealerTurn(room, t); }, 1200);
    touch(room, t);
  }
  function act(room, t, pid, a) {
    const h = t.hands.get(pid);
    if (t.ph !== 'play' || !h || h.act || t.dAct === 'pok') return;
    if (a === 'draw') { h.c.push(t.deck.pop()); h.act = 'draw'; } else h.act = 'stand';
    if ([...t.hands.values()].every(x => x.act)) { clearTimers(t); touch(room, t); t.botT = setTimeout(() => dealerTurn(room, t), 700); }
    else touch(room, t);
  }
  function dealerTurn(room, t) {
    if (t.ph !== 'play') return;
    if (t.dAct === 'pok') return show(room, t);
    t.ph = 'dealer';
    const dealerP = room.players.get(t.dealer);
    if (t.dealer === 'host' && !hostManual(room, t)) {
      t.botT = setTimeout(() => dealerAct(room, t, evalHand(t.dh, room.set.sp).pts <= 4 ? 'draw' : 'stand'), 1600);
    } else if (dealerP && !dealerP.connected) {
      t.botT = setTimeout(() => dealerAct(room, t, evalHand(t.dh, room.set.sp).pts <= 4 ? 'draw' : 'stand'), 1600);
    } else setTimer(room, t, () => dealerAct(room, t, 'stand'));
    touch(room, t);
  }
  function dealerAct(room, t, a) {
    if (t.ph !== 'dealer' || t.dAct) return;
    clearTimers(t);
    if (a === 'draw') { t.dh.push(t.deck.pop()); t.dAct = 'draw'; } else t.dAct = 'stand';
    touch(room, t);
    t.botT = setTimeout(() => show(room, t), 1000);
  }
  function show(room, t) {
    if (t.ph === 'show' || t.ph === 'idle' || !t.dh.length) return;
    clearTimers(t);
    const sp = room.set.sp, dv = evalHand(t.dh, sp);
    let tot = 0, wins = 0;
    for (const [pid, h] of t.hands) {
      const v = evalHand(h.c, sp), r = cmp(v, dv);
      h.res = r > 0 ? 'win' : r < 0 ? 'lose' : 'tie';
      if (room.set.betMode === 'none') { h.delta = r > 0 ? NOBET * v.deng : 0; if (r < 0) tot += NOBET * dv.deng; }
      else { h.delta = r > 0 ? h.bet * v.deng : r < 0 ? -h.bet * dv.deng : 0; tot -= h.delta; }
      if (r > 0) wins++;
      const p = room.players.get(pid); if (p) { p.score += h.delta; if (r > 0) p.wins = (p.wins || 0) + 1; }
      room.last[pid] = h.delta;
      if (p && (v.sp || (v.pok && v.deng > 1) || v.deng >= 3)) feed(room, `🔥 ${p.name} (โต๊ะ ${t.no}) ${v.lab} ${h.res === 'win' ? '+' + h.delta : ''}`.trim());
    }
    if (room.set.betMode === 'none' && tot < 0) tot = 0;
    t.dDelta = tot;
    if (t.dealer === 'host') room.bank += room.set.betMode === 'none' ? 0 : tot;
    else { const d = room.players.get(t.dealer); if (d) { d.score += tot; room.last[d.id] = tot; if (tot > 0) d.wins = (d.wins || 0) + 1; } }
    const dn = pname(room, t.dealer);
    if (t.hands.size >= 3 && wins === 0 && [...t.hands.values()].every(h => h.res === 'lose')) feed(room, `👑 เจ้ามือโต๊ะ ${t.no} (${dn}) กินรวบทั้งโต๊ะ!`);
    else if (t.hands.size >= 3 && [...t.hands.values()].every(h => h.res === 'win')) feed(room, `💸 เจ้ามือโต๊ะ ${t.no} (${dn}) จ่ายรวบทั้งโต๊ะ!`);
    if (dv.pok || dv.sp) feed(room, `👑 เจ้ามือโต๊ะ ${t.no} ได้ ${dv.lab}`);
    t.ph = 'show'; t.showAt = Date.now();
    rotateDealer(room, t);
    const active = room.tables.filter(x => x.ph !== 'idle');
    if (active.every(x => x.ph === 'show')) {
      room.allShown = true;
      room.lbT = setTimeout(() => { if (room.phase === 'round' && room.allShown) toLB(room); }, 5000);
    }
    touch(room, t);
  }
  function feed(room, msg) { room.feed.unshift({ t: Date.now(), msg }); room.feed.length = Math.min(room.feed.length, 30); }
  function cancelRound(room) {
    for (const t of room.tables) { clearTimers(t); t.ph = 'idle'; t.hands = new Map(); t.dh = []; t.dAct = ''; }
    if (!room.allShown && room.phase === 'round') room.round--;
    room.phase = 'lobby'; room.allShown = false; clearTimeout(room.lbT); touch(room);
  }

  /* ---------- อันดับ ---------- */
  // อันดับ: แต้มมากกว่า → ถ้าเท่ากัน ชนะหลายตากว่า → ถ้ายังเท่า อันดับร่วม
  const ranked = room => [...room.players.values()].sort((a, b) => b.score - a.score || (b.wins || 0) - (a.wins || 0) || a.joinedAt - b.joinedAt);
  function rankMap(room) {
    const L = ranked(room), r = {};
    L.forEach((p, i) => { const q = L[i - 1]; r[p.id] = i && q.score === p.score && (q.wins || 0) === (p.wins || 0) ? r[q.id] : i + 1; });
    return r;
  }

  /* ---------- มุมมอง ---------- */
  const rem = t => t.tEnd ? Math.max(0, t.tEnd - Date.now()) : 0;
  function tableView(room, t) {
    const sp = room.set.sp, show = t.ph === 'show', dPok = t.dAct === 'pok';
    const hands = [...t.hands].map(([pid, h]) => {
      const p = room.players.get(pid) || { name: '?', connected: false };
      const vis = show || h.act === 'pok' || dPok;
      return { id: pid, name: p.name, on: p.connected, bet: h.bet, bt: h.bt, act: h.act, n: h.c.length, c: vis ? plain(h.c) : null, lab: vis && h.c.length ? evalHand(h.c, sp).lab : '', res: h.res, delta: h.delta };
    });
    const dVis = show || dPok;
    return {
      no: t.no, ph: t.ph, dealer: t.dealer, dn: pname(room, t.dealer), manual: hostManual(room, t), rem: rem(t),
      seats: atTable(room, t.no).length, onSeats: atTable(room, t.no).filter(p => p.connected).length,
      hands, decided: hands.filter(h => h.act).length, betted: hands.filter(h => h.bt).length,
      dn2: t.dh.length, dh: dVis ? plain(t.dh) : null, dlab: dVis && t.dh.length ? evalHand(t.dh, sp).lab : '', dAct: t.dAct, dDelta: t.dDelta,
    };
  }
  function hostView(room) {
    const rk = rankMap(room);
    return {
      pin: room.pin, set: room.set, phase: room.phase, round: room.round, nextIn: room.nextAt ? Math.max(0, room.nextAt - Date.now()) : 0, over: isFinal(room) && room.phase !== 'round', locked: room.locked, allShown: room.allShown, bank: room.bank, now: Date.now(),
      players: ranked(room).map(p => ({ id: p.id, name: p.name, score: p.score, wins: p.wins || 0, table: p.table, on: p.connected, rank: rk[p.id], last: room.last[p.id] ?? null, prev: room.prevRank.indexOf(p.id) })),
      tables: room.tables.map(t => tableView(room, t)), feed: room.feed.slice(0, 10),
    };
  }
  function playerView(room, p) {
    const rk = rankMap(room), t = room.tables[p.table - 1], h = t && t.hands.get(p.id), sp = room.set.sp;
    const isD = !!t && t.dealer === p.id && room.phase !== 'lobby' && t.ph !== 'idle';
    const o = {
      pin: room.pin, phase: room.phase, round: room.round, rounds: room.set.rounds, now: Date.now(), table: p.table || 0,
      me: { name: p.name, score: p.score, rank: rk[p.id], of: room.players.size },
      tph: t ? t.ph : 'idle', dn: t ? pname(room, t.dealer) : '', isD, inR: !!h, bets: room.set.bets, betMode: room.set.betMode, rem: t ? rem(t) : 0,
      top: ranked(room).slice(0, 5).map(x => ({ n: x.name, s: x.score, r: rk[x.id], me: x.id === p.id })),
    };
    if (h) { o.bet = h.bet; o.bt = h.bt; o.act = h.act; o.canAct = t.ph === 'play' && !h.act && t.dAct !== 'pok'; if (h.c.length) { o.hand = plain(h.c); o.ev = evalHand(h.c, sp); } if (t.ph === 'show') { o.res = h.res; o.delta = h.delta; } }
    if (isD) { o.hand = plain(t.dh); o.ev = t.dh.length ? evalHand(t.dh, sp) : null; o.act = t.dAct; o.canAct = t.ph === 'dealer' && !t.dAct; if (t.ph === 'show') { o.delta = t.dDelta; o.res = t.dDelta > 0 ? 'win' : t.dDelta < 0 ? 'lose' : 'tie'; } }
    if (t && (t.ph === 'show' || t.dAct === 'pok') && t.dh.length) { o.dh = plain(t.dh); o.dev = evalHand(t.dh, sp); }
    return o;
  }

  /* ---------- ส่งข้อมูลแบบรวมรอบ (กันส่งถี่เกินไปเมื่อคนเยอะ) ---------- */
  function touch(room, t) {
    if (t) room.dirty.add(t.no); else room.dirtyAll = true;
    if (room.flushT) return;
    room.flushT = setTimeout(() => flush(room), 80);
  }
  function flush(room) {
    room.flushT = null;
    if (!rooms.has(room.pin)) return;
    if (room.hostSocket) nsp.to(room.hostSocket).emit('host:state', hostView(room));
    const all = room.dirtyAll, tabs = room.dirty;
    for (const p of room.players.values()) {
      if (!p.socketId || !p.connected) continue;
      if (all || tabs.has(p.table) || room.phase === 'lb' || room.phase === 'final') nsp.to(p.socketId).emit('player:state', playerView(room, p));
    }
    // อันดับเปลี่ยนเมื่อโต๊ะใดเปิดไพ่ → ส่งให้ทุกคนเฉพาะตอนนั้น (คะแนน/อันดับบนหัวจอ)
    room.dirtyAll = false; room.dirty = new Set();
  }

  /* ---------- Socket ---------- */
  nsp.on('connection', socket => {
    let role = null, room = null, player = null;
    const isHost = () => role === 'host' && room && room.hostSocket === socket.id && rooms.has(room.pin);
    const H = fn => (...a) => { if (isHost()) { try { fn(...a); } catch (e) { console.error('card host', e); } } };
    const tableOf = no => room.tables[int(no, 1, 999, 0) - 1];

    socket.on('host:create', async (data, ack) => {
      try {
        const user = await userFromCookie(socket.handshake.headers.cookie);
        if (!user) return ack?.({ ok: false, error: 'หมดเวลาการเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่', auth: true });
        if (user.must_change) return ack?.({ ok: false, error: 'กรุณาเปลี่ยนรหัสผ่านก่อนใช้งาน' });
        const pin = newPin();
        room = {
          pin, hostToken: token(), hostSocket: socket.id, ownerId: user.id, set: cleanSet(data?.set || {}),
          players: new Map(), names: new Set(), tables: [newTable(1)], phase: 'lobby', round: 0, locked: false,
          allShown: false, bank: 0, prevRank: [], last: {}, feed: [], dirty: new Set(), dirtyAll: false, flushT: null, createdAt: Date.now(),
        };
        rooms.set(pin, room); role = 'host';
        ack?.({ ok: true, pin, hostToken: room.hostToken });
        touch(room);
      } catch (e) { console.error(e); ack?.({ ok: false, error: 'เกิดข้อผิดพลาด ลองใหม่อีกครั้ง' }); }
    });
    socket.on('host:rejoin', ({ pin, hostToken } = {}, ack) => {
      const r = rooms.get(String(pin));
      if (!r || r.hostToken !== hostToken) return ack?.({ ok: false });
      room = r; role = 'host'; r.hostSocket = socket.id;
      ack?.({ ok: true }); touch(r);
    });
    socket.on('host:set', H(b => {
      const old = room.set; room.set = cleanSet(b || {}, old);
      if (room.phase === 'lobby' && (old.per !== room.set.per || old.dealerMode !== room.set.dealerMode)) room.tables.forEach(t => { if (room.set.dealerMode === 'host') t.dealer = 'host'; });
      touch(room);
    }));
    socket.on('host:start', H((_, ack) => { const ok = startRound(room); if (typeof ack === 'function') ack({ ok, error: ok ? '' : isFinal(room) ? 'ครบจำนวนตาแล้ว กด “เริ่มเกมใหม่” หรือเพิ่มจำนวนตาในตั้งค่า' : 'ยังไม่มีผู้เล่นออนไลน์ ให้ผู้เล่นสแกน QR เข้าห้องก่อน' }); }));
    socket.on('host:newgame', H(() => { for (const p of room.players.values()) p.score = room.set.betMode === 'none' ? 0 : room.set.start, p.wins = 0; room.bank = 0; room.round = 0; room.feed = []; room.last = {}; room.prevRank = []; cancelRound(room); }));
    socket.on('host:deal', H(no => { for (const t of no ? [tableOf(no)] : room.tables) if (t && t.ph === 'bet') deal(room, t); }));
    socket.on('host:skip', H(no => {
      for (const t of no ? [tableOf(no)] : room.tables) {
        if (!t) continue;
        if (t.ph === 'bet') deal(room, t);
        else if (t.ph === 'play') { clearTimers(t); for (const h of t.hands.values()) if (!h.act) h.act = 'stand'; dealerTurn(room, t); }
        else if (t.ph === 'dealer' && !t.dAct) dealerAct(room, t, 'stand');
      }
    }));
    socket.on('host:dact', H(({ no, a } = {}) => { const t = tableOf(no); if (t) dealerAct(room, t, a === 'draw' ? 'draw' : 'stand'); }));
    socket.on('host:peek', H((no, ack) => { const t = tableOf(no); if (typeof ack === 'function') ack(t && t.dh.length ? { ok: true, dh: plain(t.dh), lab: evalHand(t.dh, room.set.sp).lab } : { ok: false }); }));
    socket.on('host:lb', H(() => { if (room.phase === 'round' && room.allShown) toLB(room); }));
    socket.on('host:end', H(() => { clearTimeout(room.nextT); room.nextAt = 0; if (room.phase === 'round' && !room.allShown) cancelRound(room); else { room.tables.forEach(t => { clearTimers(t); t.ph = 'idle'; t.hands = new Map(); t.dh = []; t.dAct = ''; }); room.phase = 'lobby'; touch(room); } }));
    socket.on('host:cancel', H(() => cancelRound(room)));
    socket.on('host:lock', H(v => { room.locked = !!v; touch(room); }));
    socket.on('host:shuffle', H(() => { if (room.phase === 'round' && !room.allShown) return; shuffleTables(room); room.phase = 'lobby'; touch(room); }));
    socket.on('host:dealer', H(({ no, pid } = {}) => {
      const t = tableOf(no); if (!t || (room.phase === 'round' && !room.allShown && t.ph !== 'idle')) return;
      const p = room.players.get(pid);
      t.dealer = p && p.table === t.no ? p.id : 'host'; touch(room);
    }));
    socket.on('host:move', H(({ pid, no } = {}) => {
      const p = room.players.get(pid), n = int(no, 1, 99, 0); if (!p || !n) return;
      if (room.phase === 'round' && !room.allShown) return;
      while (room.tables.length < n) room.tables.push(newTable(room.tables.length + 1));
      for (const t of room.tables) if (t.dealer === p.id) t.dealer = 'host';
      p.table = n; touch(room);
    }));
    socket.on('host:reset', H(() => { for (const p of room.players.values()) p.score = room.set.betMode === 'none' ? 0 : room.set.start, p.wins = 0; room.bank = 0; room.round = 0; room.feed = []; room.last = {}; room.prevRank = []; cancelRound(room); }));
    socket.on('host:kick', H(id => {
      const p = room.players.get(id); if (!p) return;
      for (const t of room.tables) { t.hands.delete(id); if (t.dealer === id) t.dealer = 'host'; }
      room.players.delete(id); room.names.delete(p.name.toLowerCase());
      if (p.socketId) nsp.to(p.socketId).emit('player:kicked');
      touch(room);
    }));
    socket.on('host:close', H(() => {
      room.tables.forEach(clearTimers); clearTimeout(room.lbT); clearTimeout(room.nextT);
      for (const p of room.players.values()) if (p.socketId) nsp.to(p.socketId).emit('player:closed');
      rooms.delete(room.pin); room = null; role = null;
    }));

    socket.on('player:join', ({ pin, name, playerId } = {}, ack) => {
      const r = rooms.get(String(pin || '').trim());
      if (!r) return ack?.({ ok: false, error: 'ไม่พบห้อง Funny Card นี้ กรุณาตรวจสอบ PIN' });
      if (playerId && r.players.has(playerId)) {
        const p = r.players.get(playerId);
        p.socketId = socket.id; p.connected = true;
        room = r; player = p; role = 'player';
        ack?.({ ok: true, playerId: p.id, name: p.name });
        if (!p.table) ensureTables(r);
        socket.emit('player:state', playerView(r, p)); touch(r);
        return;
      }
      if (!name) return ack?.({ ok: true, needName: true });
      if (r.locked) return ack?.({ ok: false, error: 'ผู้จัดล็อกห้องแล้ว ไม่สามารถเข้าร่วมได้' });
      const nm = cleanName(name);
      if (!nm) return ack?.({ ok: false, error: 'กรุณาใส่ชื่อ' });
      if (r.names.has(nm.toLowerCase())) return ack?.({ ok: false, error: 'ชื่อนี้มีคนใช้แล้ว ลองชื่ออื่น' });
      if (r.players.size >= 500) return ack?.({ ok: false, error: 'ห้องเต็มแล้ว' });
      const p = { id: token(), name: nm, score: r.set.betMode === 'none' ? 0 : r.set.start, table: 0, socketId: socket.id, connected: true, joinedAt: Date.now() };
      r.players.set(p.id, p); r.names.add(nm.toLowerCase());
      room = r; player = p; role = 'player';
      ensureTables(r);
      ack?.({ ok: true, playerId: p.id, name: p.name });
      socket.emit('player:state', playerView(r, p)); touch(r);
    });
    const P = fn => (...a) => { if (role === 'player' && room && player && room.players.has(player.id) && rooms.has(room.pin)) fn(...a); };
    socket.on('player:bet', P(v => {
      const t = room.tables[player.table - 1]; const h = t && t.hands.get(player.id); v = Number(v);
      if (!h || t.ph !== 'bet' || room.set.betMode === 'fixed' || !room.set.bets.includes(v)) return;
      h.bet = v; h.bt = true; touch(room, t);
      if ([...t.hands.values()].every(x => x.bt)) { clearTimers(t); t.botT = setTimeout(() => { if (t.ph === 'bet') deal(room, t); }, 600); }
    }));
    socket.on('player:act', P(a => { const t = room.tables[player.table - 1]; if (t) act(room, t, player.id, a === 'draw' ? 'draw' : 'stand'); }));
    socket.on('player:dact', P(a => { const t = room.tables[player.table - 1]; if (t && t.dealer === player.id) dealerAct(room, t, a === 'draw' ? 'draw' : 'stand'); }));
    socket.on('disconnect', () => {
      if (role === 'player' && player && room && player.socketId === socket.id) {
        player.connected = false;
        const t = room.tables[player.table - 1];
        if (t && t.dealer === player.id && t.ph === 'dealer' && !t.dAct) t.botT = setTimeout(() => dealerAct(room, t, evalHand(t.dh, room.set.sp).pts <= 4 ? 'draw' : 'stand'), 1500);
        touch(room, t);
      }
    });
  });

  setInterval(() => {
    const now = Date.now();
    for (const [pin, r] of rooms) if (now - r.createdAt > ROOM_TTL_MS) { r.tables.forEach(clearTimers); rooms.delete(pin); }
  }, 10 * 60e3);

  // ให้หน้าแรก (ใส่ PIN) รู้ว่าเป็นห้อง Funny Card
  app.get('/api/card/exists/:pin', (req, res) => res.json({ ok: rooms.has(String(req.params.pin)) }));
  return { rooms, evalHand };
};
