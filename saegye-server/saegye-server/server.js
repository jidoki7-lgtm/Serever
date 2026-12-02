// 사계의 문양 — 멀티플레이 서버 (의존성 없음, Node 18+)
// 하는 일: 정적 파일(public/) 제공 + /ws 웹소켓으로 "채널별 접속자 상태(presence)"를 중계.
// 전투 계산은 방장(호스트) 브라우저가 하고, 서버는 메시지만 전달합니다.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CLIENTS = +process.env.MAX_CLIENTS || 400;
const MAX_PER_IP = +process.env.MAX_PER_IP || 12;
const MAX_MSG = 16 * 1024;          // 메시지 1개 최대 크기
const MAX_PRES = 6 * 1024;          // presence 값 1개 최대 크기
const PARTY_CAP = 8;                // 파티 채널 최대 접속(5명 + 여유)
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || ''; // 예: https://내도메인.com (비우면 같은 호스트만)

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok ' + clients.size); return; }
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('없는 페이지예요'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

/* ───────── channels ───────── */
const clients = new Set();
const channels = new Map(); // name -> Map(id -> client)
const ipCount = new Map();
const CH_RE = /^[a-z0-9-]{0,24}$/;
const KEY_RE = /^[a-z]{1,4}$/;

function frame(op, payload) {
  const n = payload.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
  return Buffer.concat([h, payload]);
}

class Client {
  constructor(sock, ip) {
    this.sock = sock; this.ip = ip; this.buf = Buffer.alloc(0); this.frags = []; this.fragLen = 0;
    this.id = crypto.randomBytes(4).toString('hex'); this.alive = true; this.closed = false;
    this.tokens = 160; this.tokenAt = Date.now(); this.chans = new Map(); // name -> presence object
    sock.setNoDelay(true);
    sock.on('data', d => this.onData(d));
    sock.on('close', () => this.close());
    sock.on('error', () => this.close());
  }
  send(obj) { this.raw(frame(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)))); }
  raw(buf) {
    if (this.closed) return;
    if (this.sock.writableLength > 2e6) { this.close(); return; } // 너무 느린 연결은 끊음
    this.sock.write(buf);
  }
  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80; let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2)) return this.kill(); len = b.readUInt32BE(6); off = 10; }
      if (!masked || len > MAX_MSG) return this.kill();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4); const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) { this.raw(frame(8, Buffer.alloc(0))); return this.kill(); }
      if (op === 9) { this.raw(frame(10, payload)); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op === 1 || op === 0) {
        this.frags.push(payload); this.fragLen += len;
        if (this.fragLen > MAX_MSG) return this.kill();
        if (fin) { const s = Buffer.concat(this.frags).toString('utf8'); this.frags = []; this.fragLen = 0; this.onMsg(s); if (this.closed) return; }
      }
    }
  }
  onMsg(s) {
    const now = Date.now(); this.tokens = Math.min(200, this.tokens + (now - this.tokenAt) * 0.1); this.tokenAt = now; // 초당 100개
    if (--this.tokens < 0) return this.kill();
    let m; try { m = JSON.parse(s); } catch (e) { return; }
    if (!m || typeof m !== 'object' || typeof m.ch !== 'string' || !CH_RE.test(m.ch)) return;
    if (m.t === 'join') this.join(m.ch);
    else if (m.t === 'leave') this.leave(m.ch, true);
    else if (m.t === 'pres') this.pres(m.ch, m.patch);
  }
  join(name) {
    if (this.chans.has(name)) return;
    if (this.chans.size >= 3) return;
    let ch = channels.get(name);
    if (!ch) { ch = new Map(); channels.set(name, ch); }
    if (name !== '' && ch.size >= PARTY_CAP) { this.send({ t: 'full', ch: name }); if (!ch.size) channels.delete(name); return; }
    const peers = {}; for (const [id, c] of ch) peers[id] = c.chans.get(name);
    ch.set(this.id, this); this.chans.set(name, {});
    this.send({ t: 'snap', ch: name, peers });
    this.cast(name, { t: 'in', ch: name, peer: this.id });
  }
  leave(name, announce) {
    if (!this.chans.has(name)) return;
    this.chans.delete(name);
    const ch = channels.get(name); if (!ch) return;
    ch.delete(this.id);
    if (!ch.size && name !== '') channels.delete(name);
    else if (announce !== false) this.cast(name, { t: 'out', ch: name, peer: this.id });
  }
  pres(name, patch) {
    const cur = this.chans.get(name); if (!cur || !patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    const clean = {}; let n = 0;
    for (const k of Object.keys(patch)) {
      if (!KEY_RE.test(k) || ++n > 6) return;
      const v = patch[k];
      if (v === null) { delete cur[k]; clean[k] = null; continue; }
      if (JSON.stringify(v).length > MAX_PRES) return;
      cur[k] = v; clean[k] = v;
    }
    this.cast(name, JSON.stringify({ t: 'p', ch: name, peer: this.id, patch: clean }));
  }
  cast(name, msg) {
    const ch = channels.get(name); if (!ch) return;
    const s = typeof msg === 'string' ? msg : JSON.stringify(msg);
    const f = frame(1, Buffer.from(s));
    for (const [id, c] of ch) if (id !== this.id) c.raw(f);
  }
  kill() { try { this.sock.destroy(); } catch (e) {} this.close(); }
  close() {
    if (this.closed) return; this.closed = true; clients.delete(this);
    for (const name of [...this.chans.keys()]) this.leave(name, true);
    const n = (ipCount.get(this.ip) || 1) - 1; if (n <= 0) ipCount.delete(this.ip); else ipCount.set(this.ip, n);
  }
}

server.on('upgrade', (req, socket) => {
  const url = (req.url || '').split('?')[0];
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin;
  const okOrigin = !origin || (ALLOWED_ORIGIN ? origin === ALLOWED_ORIGIN : (() => { try { return new URL(origin).host === req.headers.host; } catch (e) { return false; } })());
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.socket.remoteAddress || '?';
  if (url !== '/ws' || !key || !okOrigin || clients.size >= MAX_CLIENTS || (ipCount.get(ip) || 0) >= MAX_PER_IP) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const c = new Client(socket, ip);
  clients.add(c); ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
  c.send({ t: 'hello', id: c.id });
  c.join('');
});

setInterval(() => {
  for (const c of clients) { if (!c.alive) { c.kill(); continue; } c.alive = false; c.raw(frame(9, Buffer.alloc(0))); }
}, 20000).unref();

server.listen(PORT, () => console.log('사계의 문양 서버 실행 중 → http://localhost:' + PORT));
