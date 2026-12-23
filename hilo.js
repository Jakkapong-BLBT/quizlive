// High-Low (Hi-Lo) — ทอยลูกเต๋า 3 ลูก บนกระดานจอใหญ่ ผู้เล่นแทง/ทายผ่านมือถือ (Socket.IO namespace /hilo)
// ผู้จัด: /hilo-host.html (ต้องล็อกอิน)  •  ผู้เล่น: /hilo.html?pin=xxxxxx
// แต้มทั้งหมดเป็นแต้มสมมุติเพื่อความสนุก ไม่ใช่เงินจริง
const crypto = require('crypto');

module.exports = function hilo({ app, io, userFromCookie, pinTaken }) {
  const nsp = io.of('/hilo');
  /** @type {Map<string, any>} */
  const rooms = new Map();
  const ROOM_TTL_MS = 8 * 3600e3, ROLL_MS = 3800, RESULT_MS = 7000, LB_AUTO_MS = 10000;
  const token = () => crypto.randomBytes(16).toString('hex');
  const newPin = () => { let p; do { p = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(p) || pinTaken(p)); return p; };
  const cleanName = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
  const int = (v, lo, hi, d) => { const n = parseInt(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

  /* ---------- กระดาน & อัตราจ่าย ---------- */
  // จ่าย = กำไรต่อ 1 แต้มที่ลง (ชนะได้ทุนคืน + กำไร)
  const SPOTS = { lo: 1, hi: 1, h11: 5, tAny: 24 };
  for (let n = 1; n <= 6; n++) { SPOTS['n' + n] = 1; SPOTS['t' + n] = 150; }
  for (let a = 1; a <= 6; a++) for (let b = a + 1; b <= 6; b++) SPOTS['p' + a + b] = 5;
  const NOBET = { lo: 100, hi: 100, h11: 500, tAny: 1000, num: 50 }; // โหมดทายผล (ไม่มีเดิมพัน)

  const triple = d => d[0] === d[1] && d[1] === d[2];
  const sumOf = d => d[0] + d[1] + d[2];
  // คืนค่าตัวคูณกำไรของช่องนั้น (0 = แพ้)
  function spotWin(key, d) {
    const s = sumOf(d), t = triple(d);
    if (key === 'hi') return !t && s >= 11 ? 1 : 0;
    if (key === 'lo') return !t && s <= 10 ? 1 : 0;
    if (key === 'h11') return s === 11 ? 5 : 0;
    if (key === 'tAny') return t ? 24 : 0;
    if (key[0] === 'n') { const n = +key[1]; return d.filter(x => x === n).length; }
    if (key[0] === 't') return t && d[0] === +key[1] ? 150 : 0;
    if (key[0] === 'p') { const a = +key[1], b = +key[2]; return d.includes(a) && d.includes(b) ? 5 : 0; }
    return 0;
  }
  const newStats = () => ({ n: 0, hi: 0, lo: 0, h11: 0, tong: 0, f: [0, 0, 0, 0, 0, 0] });
  const label = d => triple(d) ? 'ตอง ' + d[0] : sumOf(d) === 11 ? '11 ไฮโล' : sumOf(d) >= 11 ? 'สูง' : 'ต่ำ';
  const kind = d => triple(d) ? 'tong' : sumOf(d) === 11 ? 'h11' : sumOf(d) >= 11 ? 'hi' : 'lo';

  /* ---------- ตั้งค่า ---------- */
  function cleanSet(b = {}, old = {}) {
    const o = { ...{ betMode: 'bet', start: 1000, chips: [10, 50, 100, 500], dt: 20, rounds: 10, autoNext: false, autoLB: true }, ...old };
    if (b.betMode !== undefined) o.betMode = b.betMode === 'none' ? 'none' : 'bet';
    if (b.start !== undefined) o.start = int(b.start, 1, 1e7, 1000);
    if (b.chips !== undefined) { const a = String(Array.isArray(b.chips) ? b.chips.join(',') : b.chips).split(/[ ,]+/).map(Number).filter(x => Number.isInteger(x) && x > 0 && x <= 1e6); o.chips = [...new Set(a)].sort((x, y) => x - y).slice(0, 6); if (!o.chips.length) o.chips = [10]; }
    if (b.dt !== undefined) o.dt = int(b.dt, 0, 120, 20);
    if (b.rounds !== undefined) o.rounds = int(b.rounds, 0, 200, 10);
    for (const k of ['autoNext', 'autoLB']) if (b[k] !== undefined) o[k] = !!b[k];
    return o;
  }

  /* ---------- อันดับ ---------- */
  const ranked = room => [...room.players.values()].sort((a, b) => b.score - a.score || b.wins - a.wins || a.joinedAt - b.joinedAt);
  function rankMap(room) {
    const L = ranked(room), r = {};
    L.forEach((p, i) => { const q = L[i - 1]; r[p.id] = i && q.score === p.score && q.wins === p.wins ? r[q.id] : i + 1; });
    return r;
  }

  /* ---------- รอบการเล่น ---------- */
  const isFinal = room => room.set.rounds > 0 && room.round >= room.set.rounds;
  const clearT = room => { for (const k of ['betT', 'rollT', 'resT', 'nextT']) { clearTimeout(room[k]); room[k] = null; } room.endAt = 0; room.nextAt = 0; };
  const staked = p => p.bets.reduce((a, b) => a + b.amt, 0);

  function startRound(room) {
    if (isFinal(room)) return { ok: false, error: 'ครบจำนวนตาแล้ว กด “เริ่มเกมใหม่” หรือเพิ่มจำนวนตาในตั้งค่า' };
    if (![...room.players.values()].some(p => p.connected)) return { ok: false, error: 'ยังไม่มีผู้เล่นออนไลน์ ให้ผู้เล่นสแกน QR เข้าห้องก่อน' };
    clearT(room);
    room.round++; room.phase = 'bet'; room.dice = null;
    // สุ่มผลด้วย CSPRNG ของระบบ (crypto) ตั้งแต่เริ่มตา แล้วล็อกด้วยรหัส SHA-256 ให้ทุกคนเห็นก่อนแทง
    // → ผลถูกกำหนดก่อนมีคนแทง แก้ไขภายหลังไม่ได้ และตรวจสอบย้อนหลังได้ (commit–reveal)
    room.pending = [1, 2, 3].map(() => crypto.randomInt(1, 7));
    room.salt = crypto.randomBytes(16).toString('hex');
    room.commit = crypto.createHash('sha256').update(room.pending.join('-') + '|' + room.salt).digest('hex'); room.prevRank = ranked(room).map(p => p.id); room.winners = [];
    for (const p of room.players.values()) { p.bets = []; p.pick = null; p.delta = null; p.inR = true; }
    if (room.set.dt) { room.endAt = Date.now() + room.set.dt * 1000; room.betT = setTimeout(() => roll(room), room.set.dt * 1000); }
    touch(room, true);
    return { ok: true };
  }
  function roll(room) {
    if (room.phase !== 'bet') return;
    clearT(room);
    room.phase = 'roll';
    room.rollT = setTimeout(() => settle(room), ROLL_MS);
    touch(room, true);
  }
  function settle(room) {
    if (room.phase !== 'roll') return;
    clearT(room);
    const d = room.dice = room.pending; room.pending = null;
    const none = room.set.betMode === 'none';
    for (const p of room.players.values()) {
      if (!p.inR) { p.delta = null; continue; }
      let delta = 0, won = false;
      if (none) {
        if (p.pick) {
          const m = p.pick.main, n = p.pick.num;
          if (m && (m === 'tAny' ? triple(d) : spotWin(m, d))) { delta += NOBET[m]; won = true; }
          if (n) { const c = d.filter(x => x === n).length; if (c) { delta += NOBET.num * c; won = true; } }
        }
      } else {
        for (const b of p.bets) { const m = spotWin(b.k, d); b.win = m ? b.amt * m : -b.amt; delta += b.win; if (m) won = true; }
      }
      p.delta = delta; p.score += delta; p.played = (p.played || 0) + (p.bets.length || p.pick ? 1 : 0);
      if (won && delta > 0) p.wins++;
    }
    room.winners = [...room.players.values()].filter(p => p.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 5).map(p => ({ n: p.name, d: p.delta }));
    room.hist.unshift({ d, s: sumOf(d), k: kind(d), r: room.round, salt: room.salt, commit: room.commit });
    room.stats[kind(d)]++; room.stats.n++; for (const x of d) room.stats.f[x - 1]++; room.hist.length = Math.min(room.hist.length, 40);
    if (triple(d)) feed(room, `🎲 ตอง ${d[0]}! ตาที่ ${room.round}`);
    if (room.winners[0]) feed(room, `💰 ${room.winners[0].n} ได้ +${room.winners[0].d.toLocaleString('th-TH')} ตาที่ ${room.round}`);
    room.phase = 'result';
    if (room.set.autoLB) { room.nextAt = Date.now() + RESULT_MS; room.resT = setTimeout(() => { if (room.phase === 'result') toLB(room); }, RESULT_MS); }
    touch(room, true);
  }
  function toLB(room) {
    if (room.phase !== 'result') return;
    clearT(room);
    room.phase = isFinal(room) ? 'final' : 'lb';
    if (room.phase === 'lb' && room.set.autoNext) { room.nextAt = Date.now() + LB_AUTO_MS; room.nextT = setTimeout(() => { if (room.phase === 'lb') startRound(room); }, LB_AUTO_MS); }
    touch(room, true);
  }
  function cancelRound(room) {
    clearT(room);
    if (room.phase === 'bet' || room.phase === 'roll') { room.round--; for (const p of room.players.values()) { p.bets = []; p.pick = null; p.inR = false; } }
    room.phase = 'lobby'; room.pending = null; touch(room, true);
  }
  function resetScores(room) {
    clearT(room);
    for (const p of room.players.values()) { p.score = room.set.betMode === 'none' ? 0 : room.set.start; p.wins = 0; p.bets = []; p.lastBets = []; p.pick = null; p.delta = null; p.inR = false; p.played = 0; }
    room.round = 0; room.hist = []; room.stats = newStats(); room.feed = []; room.prevRank = []; room.winners = []; room.dice = null; room.phase = 'lobby'; touch(room, true);
  }
  function feed(room, msg) { room.feed.unshift({ t: Date.now(), msg }); room.feed.length = Math.min(room.feed.length, 20); }

  /* ---------- มุมมอง ---------- */
  function boardTotals(room) {
    const tot = {};
    if (room.set.betMode === 'none') {
      for (const p of room.players.values()) if (p.pick) {
        if (p.pick.main) (tot[p.pick.main] ||= { a: 0, n: 0 }).n++;
        if (p.pick.num) (tot['n' + p.pick.num] ||= { a: 0, n: 0 }).n++;
      }
    } else {
      for (const p of room.players.values()) { const seen = new Set(); for (const b of p.bets) { const t = (tot[b.k] ||= { a: 0, n: 0 }); t.a += b.amt; if (!seen.has(b.k)) { t.n++; seen.add(b.k); } } }
    }
    return tot;
  }
  const remain = room => room.endAt ? Math.max(0, room.endAt - Date.now()) : 0;
  function hostView(room) {
    const rk = rankMap(room), on = [...room.players.values()].filter(p => p.connected);
    const inR = [...room.players.values()].filter(p => p.inR);
    return {
      pin: room.pin, set: room.set, phase: room.phase, round: room.round, locked: room.locked, now: Date.now(),
      rem: remain(room), nextIn: room.nextAt ? Math.max(0, room.nextAt - Date.now()) : 0, over: isFinal(room),
      dice: room.phase === 'result' || room.phase === 'lb' || room.phase === 'final' ? room.dice : null,
      lab: room.dice ? label(room.dice) : '', kind: room.dice ? kind(room.dice) : '', sum: room.dice ? sumOf(room.dice) : 0,
      totals: boardTotals(room), betted: inR.filter(p => p.bets.length || p.pick).length, inRound: inR.length,
      hist: room.hist.slice(0, 24), stats: room.stats, commit: room.phase === 'lobby' ? '' : room.commit,
      salt: room.dice && room.phase !== 'bet' && room.phase !== 'roll' ? room.salt : '', winners: room.winners, feed: room.feed.slice(0, 8),
      online: on.length,
      players: ranked(room).map(p => ({ id: p.id, name: p.name, score: p.score, wins: p.wins, on: p.connected, rank: rk[p.id], last: p.delta, prev: room.prevRank.indexOf(p.id), bet: room.set.betMode === 'none' ? (p.pick ? 1 : 0) : staked(p) })),
    };
  }
  function playerView(room, p) {
    const rk = rankMap(room), show = room.phase === 'result' || room.phase === 'lb' || room.phase === 'final';
    return {
      pin: room.pin, phase: room.phase, round: room.round, rounds: room.set.rounds, now: Date.now(), rem: remain(room),
      mode: room.set.betMode, chips: room.set.chips, nobet: NOBET, inR: !!p.inR,
      me: { name: p.name, score: p.score, rank: rk[p.id], of: room.players.size, wins: p.wins },
      bets: p.bets.map(b => ({ k: b.k, amt: b.amt, win: show ? b.win : undefined })), staked: staked(p), pick: p.pick,
      canRepeat: !!(p.lastBets && p.lastBets.length), delta: show ? p.delta : null,
      dice: show ? room.dice : null, lab: show && room.dice ? label(room.dice) : '', kind: show && room.dice ? kind(room.dice) : '', sum: show && room.dice ? sumOf(room.dice) : 0,
      hist: room.hist.slice(0, 10).map(h => h.k), commit: room.phase === 'lobby' ? '' : room.commit, salt: show ? room.salt : '',
      top: ranked(room).slice(0, 10).map(x => ({ n: x.name, s: x.score, r: rk[x.id], me: x.id === p.id })),
    };
  }

  /* ---------- ส่งข้อมูลแบบรวมรอบ ---------- */
  // all=true → ส่งทุกคน, ไม่งั้นส่งเฉพาะผู้จัด + ผู้เล่นที่เปลี่ยน (เก็บใน room.dirty)
  function touch(room, all, p) {
    if (all) room.dirtyAll = true; else if (p) room.dirty.add(p.id);
    if (room.flushT) return;
    room.flushT = setTimeout(() => flush(room), all ? 30 : 120);
  }
  function flush(room) {
    room.flushT = null;
    if (!rooms.has(room.pin)) return;
    if (room.hostSocket) nsp.to(room.hostSocket).emit('host:state', hostView(room));
    for (const p of room.players.values()) {
      if (!p.socketId || !p.connected) continue;
      if (room.dirtyAll || room.dirty.has(p.id)) nsp.to(p.socketId).emit('player:state', playerView(room, p));
    }
    room.dirtyAll = false; room.dirty = new Set();
  }

  /* ---------- Socket ---------- */
  nsp.on('connection', socket => {
    let role = null, room = null, player = null;
    const isHost = () => role === 'host' && room && room.hostSocket === socket.id && rooms.has(room.pin);
    const H = fn => (...a) => { if (isHost()) { try { fn(...a); } catch (e) { console.error('hilo host', e); } } };

    socket.on('host:create', async (data, ack) => {
      try {
        const user = await userFromCookie(socket.handshake.headers.cookie);
        if (!user) return ack?.({ ok: false, error: 'หมดเวลาการเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่', auth: true });
        if (user.must_change) return ack?.({ ok: false, error: 'กรุณาเปลี่ยนรหัสผ่านก่อนใช้งาน' });
        const pin = newPin();
        room = {
          pin, hostToken: token(), hostSocket: socket.id, ownerId: user.id, set: cleanSet(data?.set || {}),
          players: new Map(), names: new Set(), phase: 'lobby', round: 0, locked: false, dice: null, pending: null,
          hist: [], stats: newStats(), commit: '', salt: '', feed: [], winners: [], prevRank: [], endAt: 0, nextAt: 0, dirty: new Set(), dirtyAll: false, flushT: null, createdAt: Date.now(),
        };
        rooms.set(pin, room); role = 'host';
        ack?.({ ok: true, pin, hostToken: room.hostToken });
        touch(room, true);
      } catch (e) { console.error(e); ack?.({ ok: false, error: 'เกิดข้อผิดพลาด ลองใหม่อีกครั้ง' }); }
    });
    socket.on('host:rejoin', ({ pin, hostToken } = {}, ack) => {
      const r = rooms.get(String(pin));
      if (!r || r.hostToken !== hostToken) return ack?.({ ok: false });
      room = r; role = 'host'; r.hostSocket = socket.id;
      ack?.({ ok: true }); touch(r, false);
    });
    socket.on('host:set', H(b => {
      const old = room.set; room.set = cleanSet(b || {}, old);
      // เปลี่ยนโหมดได้เฉพาะตอนยังไม่เริ่มเล่น
      if (room.round > 0 && old.betMode !== room.set.betMode) room.set.betMode = old.betMode;
      if (room.round === 0) for (const p of room.players.values()) p.score = room.set.betMode === 'none' ? 0 : room.set.start;
      touch(room, true);
    }));
    socket.on('host:start', H((_, ack) => { const r = startRound(room); if (typeof ack === 'function') ack(r); }));
    socket.on('host:roll', H(() => roll(room)));
    socket.on('host:lb', H(() => toLB(room)));
    socket.on('host:cancel', H(() => cancelRound(room)));
    socket.on('host:end', H(() => { if (room.phase === 'bet' || room.phase === 'roll') cancelRound(room); else { clearT(room); room.phase = 'lobby'; touch(room, true); } }));
    socket.on('host:newgame', H(() => resetScores(room)));
    socket.on('host:lock', H(v => { room.locked = !!v; touch(room, false); }));
    socket.on('host:kick', H(id => {
      const p = room.players.get(id); if (!p) return;
      room.players.delete(id); room.names.delete(p.name.toLowerCase());
      if (p.socketId) nsp.to(p.socketId).emit('player:kicked');
      touch(room, false);
    }));
    socket.on('host:close', H(() => {
      clearT(room);
      for (const p of room.players.values()) if (p.socketId) nsp.to(p.socketId).emit('player:closed');
      rooms.delete(room.pin); room = null; role = null;
    }));

    function attach(r, p, ack) {
      if (p.socketId && p.socketId !== socket.id) nsp.to(p.socketId).emit('player:replaced');
      p.socketId = socket.id; p.connected = true;
      room = r; player = p; role = 'player';
      ack?.({ ok: true, playerId: p.id, name: p.name });
      socket.emit('player:state', playerView(r, p)); touch(r, false);
    }
    socket.on('player:join', ({ pin, name, playerId } = {}, ack) => {
      const r = rooms.get(String(pin || '').trim());
      if (!r) return ack?.({ ok: false, error: 'ไม่พบห้อง High-Lowนี้ กรุณาตรวจสอบ PIN' });
      if (playerId && r.players.has(playerId)) return attach(r, r.players.get(playerId), ack);
      if (!name) return ack?.({ ok: true, needName: true });
      const nm = cleanName(name);
      if (!nm) return ack?.({ ok: false, error: 'กรุณาใส่ชื่อ' });
      // ชื่อเดิม → กลับเข้าคนเดิม (แต้มนับต่อ) ถ้าเครื่องเดิมไม่ตอบใน 3 วินาที
      if (r.names.has(nm.toLowerCase())) {
        const old = [...r.players.values()].find(x => x.name.toLowerCase() === nm.toLowerCase());
        const os = old && old.socketId && nsp.sockets.get(old.socketId);
        if (!old) return ack?.({ ok: false, error: 'ชื่อนี้มีคนใช้แล้ว ลองชื่ออื่น' });
        if (!old.connected || !os) return attach(r, old, ack);
        return os.timeout(3000).emit('player:ping', err => {
          if (err) return attach(r, old, ack);
          ack?.({ ok: false, error: 'ชื่อนี้มีคนใช้อยู่ในห้องแล้ว ลองชื่ออื่น (ถ้าเป็นคุณเองที่หลุดมา ให้ปิดหน้าเกมในเครื่องเดิมก่อน)' });
        });
      }
      if (r.locked) return ack?.({ ok: false, error: 'ผู้จัดล็อกห้องแล้ว ไม่สามารถเข้าร่วมได้' });
      if (r.players.size >= 500) return ack?.({ ok: false, error: 'ห้องเต็มแล้ว' });
      const p = { id: token(), name: nm, score: r.set.betMode === 'none' ? 0 : r.set.start, wins: 0, bets: [], lastBets: [], pick: null, delta: null, inR: r.phase === 'bet', socketId: socket.id, connected: true, joinedAt: Date.now() };
      r.players.set(p.id, p); r.names.add(nm.toLowerCase());
      attach(r, p, ack);
    });

    const P = fn => (...a) => {
      const ack = typeof a[a.length - 1] === 'function' ? a[a.length - 1] : null;
      if (!(role === 'player' && room && player && room.players.has(player.id) && rooms.has(room.pin) && player.socketId === socket.id)) return ack?.({ ok: false, error: 'กรุณาเข้าห้องใหม่' });
      if (room.phase !== 'bet') return ack?.({ ok: false, error: 'ปิดรับแทงแล้ว' });
      if (!player.inR) player.inR = true;
      const r = fn(...a) || { ok: true };
      ack?.(r); if (r.ok !== false) touch(room, false, player);
    };
    socket.on('player:bet', P(({ k, amt } = {}) => {
      if (room.set.betMode !== 'bet' || !SPOTS[k]) return { ok: false };
      amt = Number(amt);
      if (!room.set.chips.includes(amt)) return { ok: false };
      if (staked(player) + amt > player.score) return { ok: false, error: player.score <= 0 ? 'แต้มหมดแล้ว รอผู้จัดเริ่มเกมใหม่' : 'แต้มไม่พอ' };
      if (player.bets.length >= 60) return { ok: false, error: 'แทงได้สูงสุด 60 ครั้งต่อตา' };
      player.bets.push({ k, amt }); player.lastBets = player.bets.map(b => ({ ...b }));
    }));
    socket.on('player:undo', P(() => { player.bets.pop(); player.lastBets = player.bets.length ? player.bets.map(b => ({ ...b })) : player.lastBets; }));
    socket.on('player:clear', P(() => { player.bets = []; }));
    socket.on('player:repeat', P(() => {
      const L = (player.lastBets || []).filter(b => SPOTS[b.k] && room.set.chips.includes(b.amt));
      const tot = L.reduce((a, b) => a + b.amt, 0);
      if (!L.length) return { ok: false };
      if (tot > player.score) return { ok: false, error: 'แต้มไม่พอแทงเหมือนตาก่อน' };
      player.bets = L.map(b => ({ k: b.k, amt: b.amt }));
    }));
    socket.on('player:pick', P(({ main, num } = {}) => {
      if (room.set.betMode !== 'none') return { ok: false };
      const m = ['lo', 'hi', 'h11', 'tAny'].includes(main) ? main : null, n = int(num, 0, 6, 0) || null;
      player.pick = m || n ? { main: m, num: n } : null;
    }));
    socket.on('disconnect', () => {
      if (role === 'player' && player && room && player.socketId === socket.id) { player.connected = false; touch(room, false); }
    });
  });

  setInterval(() => {
    const now = Date.now();
    for (const [pin, r] of rooms) if (now - r.createdAt > ROOM_TTL_MS) { clearT(r); rooms.delete(pin); }
  }, 10 * 60e3);

  app.get('/api/hilo/exists/:pin', (req, res) => res.json({ ok: rooms.has(String(req.params.pin)) }));
  return { rooms, spotWin };
};
