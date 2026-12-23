// ทดสอบ Funny Card: จำลองผู้เล่นพร้อมกัน แล้วเล่นหลายรอบอัตโนมัติ
// ใช้: node cardtest.js [จำนวนผู้เล่น] [URL] [username] [password] [dealerMode host|player]
const { io } = require('socket.io-client');
const N = +process.argv[2] || 120;
const URL = process.argv[3] || 'http://localhost:3000';
const USER = process.argv[4] || 'admin', PASS = process.argv[5] || '';
const MODE = process.argv[6] || 'host';
const ROUNDS = +process.env.ROUNDS || 3;
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const lr = await fetch(URL + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASS }) });
  if (!lr.ok) { console.error('ล็อกอินไม่สำเร็จ', await lr.text()); process.exit(1); }
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const host = io(URL + '/card', { extraHeaders: { cookie }, transports: ['websocket'] });
  let hs = null; host.on('host:state', s => hs = s);
  await new Promise(r => host.on('connect', r));
  const c = await new Promise(r => host.emit('host:create', { set: { dt: 8, per: 12, dealerMode: MODE, betMode: 'choose', bets: [10, 20, 50, 100], start: 1000 } }, r));
  if (!c.ok) { console.error(c); process.exit(1); }
  console.log('PIN', c.pin);
  const players = [];
  let errors = 0, stateMsgs = 0;
  for (let i = 0; i < N; i++) {
    const s = io(URL + '/card', { transports: ['websocket'], forceNew: true });
    const p = { s, st: null, i };
    s.on('player:state', st => {
      stateMsgs++; p.st = st;
      // พฤติกรรมผู้เล่นจำลอง (ช้าบ้างเร็วบ้าง บางคนไม่กดเลยให้หมดเวลา)
      if (st.inR && st.tph === 'bet' && !st.bt && !p.bt && i % 7 !== 0) { p.bt = 1; setTimeout(() => s.emit('player:bet', st.bets[i % st.bets.length]), 200 + (i * 37) % 2000); }
      if (st.canAct && !st.isD && !p.acted && i % 9 !== 0) { p.acted = 1; setTimeout(() => s.emit('player:act', st.ev && st.ev.pts <= 4 ? 'draw' : 'stand'), 300 + (i * 53) % 2500); }
      if (st.canAct && st.isD && !p.dacted) { p.dacted = 1; setTimeout(() => s.emit('player:dact', st.ev && st.ev.pts <= 4 ? 'draw' : 'stand'), 800); }
      if (st.tph !== 'bet') p.bt = 0; if (st.tph !== 'play') p.acted = 0; if (st.tph !== 'dealer') p.dacted = 0;
    });
    s.on('connect_error', () => errors++);
    await new Promise(r => s.on('connect', r));
    const j = await new Promise(r => s.emit('player:join', { pin: c.pin, name: 'ผู้เล่น' + (i + 1) }, r));
    if (!j.ok) { console.error('join fail', j); errors++; }
    players.push(p);
  }
  await sleep(500);
  console.log(`เข้าห้อง ${hs.players.filter(p => p.on).length}/${N} คน · ${hs.tables.length} โต๊ะ ขนาด`, hs.tables.map(t => t.onSeats).join(','));
  const startTotal = hs.players.reduce((a, p) => a + p.score, 0) + hs.bank;
  for (let r = 1; r <= ROUNDS; r++) {
    const t0 = Date.now();
    const s = await new Promise(res => host.emit('host:start', null, res));
    if (!s.ok) { console.error('start fail', s); break; }
    while (!(hs && hs.round === r && hs.allShown) && Date.now() - t0 < 60000) await sleep(200);
    const dur = ((Date.now() - t0) / 1000).toFixed(1);
    const tot = hs.players.reduce((a, p) => a + p.score, 0) + hs.bank;
    if (!hs.allShown) console.log('  STUCK detail', JSON.stringify(hs.tables.filter(t => t.ph !== 'show' && t.ph !== 'idle').map(t => ({ no: t.no, ph: t.ph, dAct: t.dAct, dealer: t.dealer, hands: t.hands.map(h => h.act + '/' + h.n) }))));
    const stuck = hs.tables.filter(t => t.ph !== 'show' && t.ph !== 'idle').map(t => t.no + ':' + t.ph);
    const withHand = players.filter(p => p.st && p.st.inR).length, dealers = players.filter(p => p.st && p.st.isD).length;
    console.log(`รอบ ${r}: จบใน ${dur} วิ · ผู้เล่นมีไพ่ ${withHand} · เจ้ามือผู้เล่น ${dealers} · แต้มรวม ${tot} (เริ่ม ${startTotal}) ${tot === startTotal ? '✅' : '❌'} · ค้าง ${stuck.length ? stuck : 'ไม่มี'}`);
    console.log('  ไฮไลต์:', hs.feed.slice(0, 3).map(f => f.msg).join(' | '));
    host.emit('host:lb'); await sleep(600);
    const lbOK = players.every(p => p.st && p.st.phase === 'lb');
    console.log('  มือถือทุกเครื่องเห็นหน้าอันดับ:', lbOK ? '✅' : '❌', '· อันดับ 1:', hs.players[0].name, hs.players[0].score);
  }
  console.log('ข้อความ state ที่ส่งถึงผู้เล่นทั้งหมด', stateMsgs, '· error', errors);
  players.forEach(p => p.s.close()); host.close(); process.exit(0);
})();
