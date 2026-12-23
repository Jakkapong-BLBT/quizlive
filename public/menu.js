// แถบเมนูด้านบน — ใช้ร่วมกันทุกหน้าผู้จัด (เพิ่ม/แก้เมนูที่นี่ที่เดียว)
const QL_MENU = [
  ['home', '🏠', 'หน้าแรก', '/home.html'],
  ['lib', '📚', 'Quiz', '/host.html#lib'],
  ['card', '🃏', 'Funny Card', '/card-host.html'],
  ['hilo', '🎲', 'High-Low', '/hilo-host.html'],
  ['wheel', '🎡', 'วงล้อสุ่มโชค', '/wheel.html'],
  ['forms', '📝', 'แบบประเมิน', '/forms.html'],
  ['hist', '📊', 'ประวัติผล', '/host.html#hist'],
];
// spa = { lib: 'vLib', hist: 'vHist' } เฉพาะหน้า host.html (สลับหน้าในตัวโดยไม่โหลดใหม่)
function qlNavHTML(active, spa) {
  const tab = ([k, ic, t, h]) => spa && spa[k]
    ? `<button class="tab" data-v="${spa[k]}">${ic} ${t}</button>`
    : `<a class="tab ${k === active ? 'on' : ''}" href="${h}">${ic} ${t}</a>`;
  const item = (id, ic, t, href, extra = '') => spa
    ? `<button id="${id}" ${extra}>${ic} ${t}</button>`
    : `<a id="${id}" href="${href}" ${extra}>${ic} ${t}</a>`;
  return `<a class="brand" href="/home.html" title="หน้าแรก">Quiz<b>Live</b></a>
    <div class="tabs">${QL_MENU.map(tab).join('')}</div>
    <details class="umenu"><summary><span class="uav">👤</span><span class="who" id="who"></span><span class="car">▾</span></summary>
      <div class="udrop"><div class="uinfo" id="uinfo"></div>
        ${item('btnPw', '🔑', 'เปลี่ยนรหัสผ่าน', '/host.html#pw')}
        ${item('btnRc', '🛟', 'รหัสกู้คืน', '/host.html#rc')}
        ${item('tabUsers', '👥', 'จัดการผู้ใช้', '/host.html#users', 'class="hidden"')}
        <button id="${spa ? 'btnLogout' : 'navLogout'}" class="out">🚪 ออกจากระบบ</button>
      </div></details>`;
}
function qlWho(me) {
  const w = document.getElementById('who'), u = document.getElementById('uinfo'), t = document.getElementById('tabUsers');
  const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  if (w) w.textContent = me.displayName || me.username;
  const left = me.expiresAt ? Math.ceil((me.expiresAt - Date.now()) / 864e5) : 0;
  if (u) u.innerHTML = `<b>${e(me.displayName)}</b><br><small>${e(me.username)}${me.role === 'super' ? ' <span class="sup">SUPER</span>' : ''}</small>${me.expiresAt ? `<br><small class="${left <= 7 ? 'exp' : ''}">⏳ บัญชีเหลือ ${left} วัน</small>` : ''}`;
  if (t) t.classList.toggle('hidden', me.role !== 'super');
}
// ปิดเมนูผู้ใช้เมื่อคลิกที่อื่น
document.addEventListener('click', e => { document.querySelectorAll('details.umenu[open]').forEach(d => { if (!d.contains(e.target) || e.target.closest('.udrop button,.udrop a')) d.open = false; }); });
