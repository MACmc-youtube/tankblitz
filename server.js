'use strict';
/*
  TANK BLITZ 3D - MÁY CHỦ ONLINE (Team Death Match)
  ------------------------------------------------
  Cách chạy:   node server.js            (cổng mặc định 3000)
               node server.js 4000       (đổi cổng)
  Yêu cầu: cài Node.js (bản 16 trở lên). Không cần cài thêm thư viện nào.

  CÁCH DỄ NHẤT: để file TankBlitz-Online.html CÙNG THƯ MỤC với server.js, chạy server, rồi mọi người mở trình duyệt vào
     http://localhost:3000/   (máy host)     hoặc     http://<IP-Tailscale-hoặc-LAN>:3000/   (máy khác)
  Trang game sẽ tự điền địa chỉ máy chủ. (Hoặc mở file HTML trực tiếp và nhập địa chỉ máy chủ, ví dụ:
     ws://192.168.1.5:3000      (cùng mạng LAN/WiFi)
     ws://IP-CONG-CỘNG:3000     (qua Internet: phải mở/forward cổng 3000 trên router,
                                  hoặc dùng ngrok / cloudflared / playit.gg để lấy địa chỉ)

  Luật: 2 đội, mỗi trận 5 phút, hạ gục = 10 điểm, đội nào đạt 300 điểm (30 hạ gục) trước thì thắng,
  hết giờ thì đội nhiều điểm hơn thắng. Bị hạ gục sẽ hồi sinh sau 10 giây. Hết trận nghỉ 12 giây rồi đổi map, đánh trận mới.
*/
const http = require('http'), crypto = require('crypto'), os = require('os');
const PORT = +(process.argv[2] || process.env.PORT || 3000);
const CFG = { dur: +(process.env.TB_DUR || 300), target: 300, pts: 10, pause: +(process.env.TB_PAUSE || 12), max: 16, tick: 50, maps: 4 };
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TANKS = ['bt7', 't3485', 'su152', 'is4', 'cy183', 'is7'];

/* ---------------- WebSocket tối giản (RFC 6455) ---------------- */
function wsSend(sock, str) {
  if (!sock || sock.destroyed || !sock.writable) return;
  const p = Buffer.from(str, 'utf8'), n = p.length; let h;
  if (n < 126) { h = Buffer.alloc(2); h[1] = n; } else if (n < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(n, 2); } else { h = Buffer.alloc(10); h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
  h[0] = 0x81; try { sock.write(Buffer.concat([h, p])); } catch (e) { }
}
function wsParse(c, onMsg, onClose) {
  let buf = c.buf;
  for (;;) {
    if (buf.length < 2) break;
    const op = buf[0] & 15, masked = !!(buf[1] & 128); let len = buf[1] & 127, o = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); o = 4; } else if (len === 127) { if (buf.length < 10) break; len = buf.readUInt32BE(6); o = 10; }
    if (len > 1 << 20) { onClose(); return; }
    if (buf.length < o + (masked ? 4 : 0) + len) break;
    let mask = null; if (masked) { mask = buf.slice(o, o + 4); o += 4; }
    const pl = Buffer.from(buf.slice(o, o + len)); buf = buf.slice(o + len);
    if (mask) for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
    if (op === 8) { onClose(); return; }
    else if (op === 9) { try { const r = Buffer.concat([Buffer.from([0x8A, pl.length]), pl]); c.sock.write(r); } catch (e) { } }
    else if (op === 1 || op === 0) onMsg(pl.toString('utf8'));
  }
  c.buf = buf;
}

/* ---------------- trạng thái trận ---------------- */
let nextId = 1; const players = new Map();
const M = { seed: 1, map: 0, start: Date.now(), phase: 'play', scores: [0, 0], endAt: 0, win: -1, no: 0 };
function newMatch() {
  M.seed = 1 + Math.floor(Math.random() * 1e6); M.map = Math.floor(Math.random() * CFG.maps); M.start = Date.now(); M.phase = 'play'; M.scores = [0, 0]; M.win = -1; M.no++;
  for (const p of players.values()) { p.k = 0; p.d = 0; p.dead = false; }
}
const remain = () => M.phase === 'play' ? Math.max(0, CFG.dur - (Date.now() - M.start) / 1000) : 0;
const bcast = (o, except) => { const s = JSON.stringify(o); for (const p of players.values()) if (p !== except) wsSend(p.sock, s); };
const roster = () => [...players.values()].map(p => ({ i: p.id, n: p.name, tk: p.tank, tm: p.team, k: p.k, d: p.d }));
function endMatch() {
  M.phase = 'end'; M.win = M.scores[0] > M.scores[1] ? 0 : M.scores[1] > M.scores[0] ? 1 : -1; M.endAt = Date.now() + CFG.pause * 1000;
  bcast({ t: 'end', win: M.win, s: M.scores, ps: roster(), next: CFG.pause });
  console.log('[trận ' + M.no + '] kết thúc', M.scores, 'thắng:', M.win < 0 ? 'hoà' : 'đội ' + (M.win + 1));
}
function matchMsg() { return { t: 'match', seed: M.seed, map: M.map, remain: remain(), s: M.scores, no: M.no }; }

function onMsg(p, str) {
  let m; try { m = JSON.parse(str); } catch (e) { return; }
  if (m.t === 'st') { // trạng thái xe của chính người chơi
    const a = p.st; a.x = +m.x || 0; a.y = +m.y || 0; a.z = +m.z || 0; a.h = +m.h || 0; a.u = +m.u || 0; a.g = +m.g || 0; a.v = +m.v || 0; a.w = +m.w || 0; a.hp = +m.hp || 0;
    p.dead = !!m.dd; p.t = Date.now();
  } else if (m.t === 'fire') {
    if (p.dead) return; const o = { t: 'fire', i: p.id, x: m.x, y: m.y, z: m.z, vx: m.vx, vy: m.vy, vz: m.vz, a: m.a | 0, pen: +m.pen || 0, dmg: +m.dmg || 0 };
    bcast(o, p);
  } else if (m.t === 'dead') {
    if (p.dead) return; p.dead = true; p.d++;
    const k = players.get(m.k);
    if (k && k !== p && k.team !== p.team && M.phase === 'play') { k.k++; M.scores[k.team] += CFG.pts; }
    bcast({ t: 'kill', k: k ? k.id : 0, v: p.id, kn: k ? k.name : '', vn: p.name, s: M.scores, ok: !!(k && k !== p && k.team !== p.team) });
    if (M.phase === 'play' && (M.scores[0] >= CFG.target || M.scores[1] >= CFG.target)) endMatch();
  } else if (m.t === 'ping') wsSend(p.sock, JSON.stringify({ t: 'pong', c: m.c }));
}
function join(c, m) {
  if (players.size >= CFG.max) { wsSend(c.sock, JSON.stringify({ t: 'full' })); c.sock.end(); return; }
  const cnt = [0, 0]; for (const q of players.values()) cnt[q.team]++;
  const team = cnt[0] < cnt[1] ? 0 : cnt[1] < cnt[0] ? 1 : Math.floor(Math.random() * 2);
  const name = String(m.name || 'Player').replace(/[<>&"']/g, '').slice(0, 14) || 'Player', tank = TANKS.includes(m.tank) ? m.tank : 'bt7';
  const p = { id: nextId++, sock: c.sock, name, tank, team, k: 0, d: 0, dead: false, t: Date.now(), st: { x: 0, y: 0, z: 0, h: 0, u: 0, g: 0, v: 0, w: 0, hp: 1 } };
  c.p = p; players.set(p.id, p);
  wsSend(p.sock, JSON.stringify(Object.assign(matchMsg(), { t: 'welcome', id: p.id, team, ps: roster(), phase: M.phase, win: M.win })));
  bcast({ t: 'join', i: p.id, n: name, tk: tank, tm: team }, p);
  console.log('[+] ' + name + ' (' + tank + ') vào đội ' + (team + 1) + ' — ' + players.size + ' người');
}
function leave(c) {
  const p = c.p; if (!p || !players.has(p.id)) return; players.delete(p.id); bcast({ t: 'leave', i: p.id }); console.log('[-] ' + p.name + ' thoát — ' + players.size + ' người');
}

/* ---------------- HTTP + nâng cấp WebSocket ---------------- */
const fs = require('fs'), path = require('path');
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  // Health check cho Render và nền tảng hosting.
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  // File trong ZIP hiện tại tên là index.html. Giữ thêm alias cũ để link cũ vẫn dùng được.
  const page = (pathname === '/' || pathname === '/online' || pathname === '/index.html' || pathname === '/TankBlitz-Online.html')
    ? path.join(__dirname, 'index.html')
    : null;
  if (page && fs.existsSync(page)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    fs.createReadStream(page).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key']; if (!key) { sock.destroy(); return; }
  const acc = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true); const c = { sock, buf: Buffer.alloc(0), p: null, frag: null };
  const close = () => { leave(c); try { sock.destroy(); } catch (e) { } };
  sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); wsParse(c, s => { if (c.p) onMsg(c.p, s); else { try { const m = JSON.parse(s); if (m.t === 'join') join(c, m); } catch (e) { } } }, close); });
  sock.on('close', close); sock.on('error', close);
});

/* ---------------- vòng lặp máy chủ: gửi ảnh chụp trạng thái 20 lần/giây ---------------- */
setInterval(() => {
  if (M.phase === 'play' && remain() <= 0) endMatch();
  else if (M.phase === 'end' && Date.now() >= M.endAt) { newMatch(); bcast(matchMsg()); bcast({ t: 'roster', ps: roster() }); console.log('[trận ' + M.no + '] bắt đầu, map ' + M.map); }
  const now = Date.now(); for (const p of players.values()) if (now - p.t > 15000) { try { p.sock.destroy(); } catch (e) { } }
  if (!players.size) return;
  const ps = []; for (const p of players.values()) { const a = p.st; ps.push([p.id, +a.x.toFixed(2), +a.y.toFixed(2), +a.z.toFixed(2), +a.h.toFixed(3), +a.u.toFixed(3), +a.g.toFixed(3), +a.v.toFixed(2), +a.w.toFixed(2), Math.round(a.hp), p.dead ? 1 : 0, p.k, p.d]); }
  bcast({ t: 'snap', r: Math.round(remain() * 10) / 10, s: M.scores, ps });
}, CFG.tick);

server.listen(PORT, '0.0.0.0', () => {
  console.log('=== TANK BLITZ 3D — MÁY CHỦ ONLINE ===\nĐang chạy ở cổng ' + PORT + '. Địa chỉ cho người chơi (LAN):');
  const ifs = os.networkInterfaces(); for (const n in ifs) for (const a of ifs[n]) if (a.family === 'IPv4' && !a.internal) console.log('   ws://' + a.address + ':' + PORT + '    (hoặc mở trình duyệt: http://' + a.address + ':' + PORT + '/ )');
  console.log('Qua Internet: mở/forward cổng ' + PORT + ' trên router, hoặc dùng ngrok/cloudflared/playit.gg.\nNhấn Ctrl+C để dừng.');
  newMatch();
});
