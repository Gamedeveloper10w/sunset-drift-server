// Sunset Drift multiplayer backend: matches the multiplayer block in index.html
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA = path.join(DATA_DIR, 'profiles.json');
const ORIGINS = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()) : '*';
const HOLD_MS = +process.env.HOLD_MS || 30000; // seat kept for a disconnected player

// Keep these two lists in the same order as MAPS and MODES in index.html
const MAPS = ['Sunset Circuit', 'Neon Oval', 'Snow Peak', 'Desert Run', 'Redwood Rally', 'Midnight City', 'Harbor Drive', 'Volcano Ring', 'Candy Coast', 'Canyon Sprint', 'Grand Prix', 'Sandbox ∞'];
const SANDBOX = 11;
const MODES = ['Free Drift', 'Drift With Bots', 'Drift Rush', 'Drift Battle', 'Sprint Race', 'Circuit Race', 'Grand Race', 'Time Attack', 'Hot Lap', 'Survival', 'Combo Master', 'Nitro Rush'];
const TRACK_MODES = new Set([4, 5, 6, 7, 8, 9]);

const NAME_RE = /^[\p{L}\p{N} _.\-]{2,16}$/u, ID_RE = /^DR-[A-Z0-9]{8}$/;
const CODE_CH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/* ---------- profiles (saved to disk) ---------- */
const profiles = new Map(); // id -> {name, hash, friends[], incoming[], outgoing[]}
try { for (const [id, p] of Object.entries(JSON.parse(fs.readFileSync(DATA, 'utf8')))) profiles.set(id, p); }
catch (e) { if (e.code !== 'ENOENT') { console.error('Could not read saved profiles:', e.message); try { fs.copyFileSync(DATA, DATA + '.bad'); } catch {} } }
let saveT = null;
function flush() {
  clearTimeout(saveT); saveT = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA + '.tmp', JSON.stringify(Object.fromEntries(profiles)));
    fs.renameSync(DATA + '.tmp', DATA);
  } catch (e) { console.error('Save failed:', e.message); }
}
const save = () => { if (!saveT) saveT = setTimeout(flush, 1000); };
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const nameOf = id => profiles.get(id)?.name || 'Driver';
const findByName = n => { const k = n.toLowerCase(); for (const [id, p] of profiles) if (p.name.toLowerCase() === k) return id; };
const cleanName = v => { const n = String(v || '').replace(/\s+/g, ' ').trim(); return NAME_RE.test(n) ? n : ''; };
function freeName(want) {
  let n = cleanName(want) || 'Driver';
  while (findByName(n)) n = (cleanName(want) || 'Driver').slice(0, 11) + ' ' + crypto.randomInt(1000, 9999);
  return n;
}

/* ---------- live state ---------- */
const sessions = new Map(); // playerId -> socket
const rooms = new Map();    // code -> room
const roomOf = new Map();   // playerId -> code
const current = id => rooms.get(roomOf.get(id));

const ADMIN_CAR = 66; // the staff-only car in index.html

/* ---------- http + socket.io ---------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, online: sessions.size, rooms: rooms.size }));
  }
  if (url === '/staff') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(__dirname, 'staff.html')).pipe(res);
  }
  if (url === '/') { // optional: serves the game itself if index.html sits next to this file
    return fs.readFile(path.join(__dirname, 'index.html'), (e, buf) => {
      res.writeHead(200, { 'Content-Type': (e ? 'text/plain' : 'text/html') + '; charset=utf-8' });
      res.end(e ? 'Sunset Drift server is running.' : buf);
    });
  }
  res.writeHead(404); res.end('Not found');
});
const io = new Server(server, { cors: { origin: ORIGINS }, maxHttpBufferSize: 1e4 });
const send = (id, ev, data) => sessions.get(id)?.emit(ev, data);

const staff = require('./staff')({ io, DATA_DIR, profiles, sessions, rooms, nameOf, roomState: r => roomState(r), lobbyList: () => lobbyList(), removePlayer: (id, t) => removePlayer(id, t) });

/* ---------- views ---------- */
const roomState = r => ({
  code: r.code, name: r.name, privacy: r.privacy, locked: r.locked, map: r.map, mode: r.mode, max: r.max, hostId: r.hostId,
  players: [...r.players].map(([id, p]) => ({ id, name: nameOf(id), ...p.look, host: id === r.hostId, offline: p.offline }))
});
const lobbyList = () => [...rooms.values()].filter(r => r.privacy === 'public').map(r => ({
  code: r.code, name: r.name, host: nameOf(r.hostId), map: MAPS[r.map], mode: MODES[r.mode], players: r.players.size, max: r.max, locked: r.locked
}));
const isFriend = (a, b) => !!profiles.get(a)?.friends.includes(b);
function joinError(r, id) {
  if (r.bans.has(id)) return 'Banned';
  if (r.players.has(id)) return '';
  if (r.locked) return 'Locked';
  if (r.players.size >= r.max) return 'Full';
  if (r.privacy === 'friends' && id !== r.hostId && !isFriend(r.hostId, id)) return 'Friends only';
  return '';
}
function friendView(me) {
  const p = profiles.get(me);
  const short = id => ({ id, name: nameOf(id) });
  return {
    friends: p.friends.map(id => {
      const online = sessions.has(id), r = online ? current(id) : null;
      const out = { ...short(id), online, inRoom: !!r, joinable: false };
      if (!r) return out;
      const err = joinError(r, me);
      if (r.privacy === 'public' || isFriend(r.hostId, me) || r.players.has(me)) Object.assign(out, { roomName: r.name, count: r.players.size, max: r.max });
      out.joinable = !err && !r.players.has(me);
      if (err) out.note = err;
      return out;
    }),
    incoming: p.incoming.map(short),
    outgoing: p.outgoing.map(short)
  };
}
const pushFriends = id => { if (sessions.has(id)) send(id, 'friends:update', friendView(id)); };
const pushAround = id => profiles.get(id)?.friends.forEach(pushFriends);

let lobbyT = null;
function pushLobby() {
  if (!lobbyT) lobbyT = setTimeout(() => { lobbyT = null; io.to('lobby').emit('lobby:rooms', lobbyList()); }, 150);
}
const pushStats = () => io.emit('stats', { online: sessions.size });
const pushBans = r => send(r.hostId, 'room:bans', [...r.bans].map(id => ({ id, name: nameOf(id) })));
function pushRoom(r) {
  io.to('r:' + r.code).emit('room:state', roomState(r));
  io.to('spec:' + r.code).emit('staff:room', roomState(r));
  for (const id of r.players.keys()) pushAround(id);
  pushLobby();
}
const say = (r, text) => io.to('r:' + r.code).emit('room:event', { text });

/* ---------- room membership ---------- */
function addPlayer(r, id, look) {
  r.players.set(id, { look, offline: false, state: null, dirty: false, timer: null });
  roomOf.set(id, r.code);
  sessions.get(id)?.join('r:' + r.code);
}
function removePlayer(id, text) {
  const r = current(id);
  if (!r) return;
  clearTimeout(r.players.get(id)?.timer);
  r.players.delete(id); roomOf.delete(id);
  sessions.get(id)?.leave('r:' + r.code);
  pushAround(id);
  if (!r.players.size) { rooms.delete(r.code); return pushLobby(); }
  if (r.hostId === id) {
    r.hostId = ([...r.players].find(([, p]) => !p.offline) || [...r.players][0])[0];
    say(r, nameOf(r.hostId) + ' is now the host');
    pushBans(r);
  }
  if (text) say(r, text);
  pushRoom(r);
}

/* ---------- input cleaning ---------- */
const int = (v, lo, hi, d) => Number.isInteger(+v) && +v >= lo && +v <= hi ? +v : d;
const num = v => Number.isFinite(+v) ? Math.max(-1e9, Math.min(1e9, +v)) : 0;
const color = (v, d) => /^#[0-9a-f]{6}$/i.test(v) ? v : d;
const look = l => ({ car: int(l?.car, 0, 500, 0), col: color(l?.col, '#e63946'), rim: color(l?.rim, '#e8e8e8'), fin: int(l?.fin, 0, 2, 0) });
const fixMode = r => { if (r.map === SANDBOX && TRACK_MODES.has(r.mode)) r.mode = 0; };
const fail = error => ({ ok: false, error });

/* ---------- connections ---------- */
io.on('connection', socket => {
  let me = null, budget = 40;
  const refill = setInterval(() => { budget = Math.min(40, budget + 10); }, 1000);
  const active = () => me && sessions.get(me) === socket;

  // every request gets a reply; `after` runs once the reply has been sent
  function on(ev, fn, open) {
    socket.on(ev, (data, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      if (--budget < 0) return reply(fail('Too many requests, slow down'));
      if (!open && !active()) return reply(fail('Not signed in'));
      try {
        let after;
        const res = fn(data && typeof data === 'object' ? data : {}, f => { after = f; });
        reply(res || { ok: true });
        after?.();
      } catch (e) { console.error(ev, e); reply(fail('Server error')); }
    });
  }
  // host-only room action
  const host = (ev, fn) => on(ev, d => {
    const r = current(me);
    if (!r) return fail('You are not in a room');
    if (r.hostId !== me) return fail('Only the host can do that');
    return fn(r, d);
  });

  staff.attach(socket, on, () => me);
  const myLook = l => { const v = look(l); if (v.car === ADMIN_CAR && !staff.isStaff(socket)) v.car = 0; return v; };

  on('hello', (d, later) => {
    const id = String(d.playerId || ''), secret = String(d.secret || '');
    if (!ID_RE.test(id) || secret.length < 16 || secret.length > 64) return fail('Bad profile');
    let p = profiles.get(id);
    if (p && p.hash !== hash(secret)) return fail('id-taken');
    if (me && me !== id) return fail('Already signed in');
    const ban = staff.banned(id);
    if (ban) return fail(ban);
    const isNew = !p;
    if (!p) { p = { name: freeName(d.name), hash: hash(secret), friends: [], incoming: [], outgoing: [] }; profiles.set(id, p); save(); }
    staff.seen(id, socket, isNew);
    const old = sessions.get(id);
    me = id; sessions.set(id, socket);
    if (old && old !== socket) { old.emit('session:replaced'); old.disconnect(true); }
    const r = current(id);
    if (r) { const s = r.players.get(id); clearTimeout(s.timer); s.offline = false; socket.join('r:' + r.code); }
    later(() => {
      if (r) { socket.emit('room:resume', roomState(r)); pushRoom(r); if (r.hostId === id) pushBans(r); }
      pushAround(id); pushStats();
    });
    return { ok: true, online: sessions.size, profile: { name: p.name }, friends: friendView(id), resume: !!r };
  }, true);

  on('profile:rename', (d, later) => {
    const name = cleanName(d.name);
    if (!name) return fail('Names need 2-16 letters, numbers, spaces or _ . -');
    const owner = findByName(name);
    if (owner && owner !== me) return fail('That username is taken');
    profiles.get(me).name = name; save();
    later(() => {
      const p = profiles.get(me);
      [...p.friends, ...p.incoming, ...p.outgoing].forEach(pushFriends);
      const r = current(me); if (r) pushRoom(r);
    });
    return { ok: true, name };
  });

  /* friends */
  const drop = (list, id) => { const i = list.indexOf(id); if (i >= 0) list.splice(i, 1); };
  function befriend(other) {
    const a = profiles.get(me), b = profiles.get(other);
    for (const [p, id] of [[a, other], [b, me]]) { drop(p.incoming, id); drop(p.outgoing, id); if (!p.friends.includes(id)) p.friends.push(id); }
    send(other, 'notice', { text: a.name + ' is now your friend' });
  }
  const changed = (later, other) => { save(); later(() => { pushFriends(me); pushFriends(other); }); };

  on('friend:request', (d, later) => {
    const t = String(d.target || '').trim();
    const other = profiles.has(t.toUpperCase()) ? t.toUpperCase() : findByName(t);
    if (!other) return fail('No player with that name or ID');
    if (other === me) return fail('That is you');
    const a = profiles.get(me), b = profiles.get(other);
    if (a.friends.includes(other)) return fail('You are already friends');
    if (a.outgoing.includes(other)) return fail('Request already sent');
    if (a.incoming.includes(other)) { befriend(other); changed(later, other); return { ok: true, msg: 'You and ' + b.name + ' are now friends' }; }
    if (a.friends.length + a.outgoing.length >= 100 || b.incoming.length >= 50) return fail('Friend list is full');
    a.outgoing.push(other); b.incoming.push(me);
    send(other, 'notice', { text: 'Friend request from ' + a.name });
    changed(later, other);
    return { ok: true, msg: 'Request sent to ' + b.name };
  });
  on('friend:accept', (d, later) => {
    const other = String(d.id);
    if (!profiles.get(me).incoming.includes(other) || !profiles.has(other)) return fail('No such request');
    befriend(other); changed(later, other);
    return { ok: true, msg: 'You and ' + nameOf(other) + ' are now friends' };
  });
  // decline / cancel / remove
  for (const [ev, mine, theirs] of [['friend:decline', 'incoming', 'outgoing'], ['friend:cancel', 'outgoing', 'incoming'], ['friend:remove', 'friends', 'friends']]) {
    on(ev, (d, later) => {
      const other = String(d.id), a = profiles.get(me), b = profiles.get(other);
      if (!b || !a[mine].includes(other)) return fail('Not found');
      drop(a[mine], other); drop(b[theirs], me); changed(later, other);
    });
  }

  /* lobby */
  const lobby = () => ({ ok: true, rooms: lobbyList(), online: sessions.size });
  on('lobby:subscribe', () => { socket.join('lobby'); return lobby(); }, true);
  on('lobby:unsubscribe', () => { socket.leave('lobby'); }, true);
  on('lobby:list', lobby);

  /* rooms */
  on('room:create', (d, later) => {
    if (rooms.size >= 500) return fail('Server is full, try again later');
    removePlayer(me);
    let code;
    do code = Array.from({ length: 6 }, () => CODE_CH[crypto.randomInt(CODE_CH.length)]).join(''); while (rooms.has(code));
    const r = {
      code, name: String(d.name || '').replace(/[<>]/g, '').trim().slice(0, 24) || nameOf(me).slice(0, 17) + "'s room",
      privacy: d.privacy === 'friends' ? 'friends' : 'public', locked: false,
      map: int(d.map, 0, MAPS.length - 1, 0), mode: int(d.mode, 0, MODES.length - 1, 0), max: int(d.max, 2, 12, 8),
      hostId: me, players: new Map(), bans: new Set()
    };
    fixMode(r); rooms.set(code, r); addPlayer(r, me, myLook(d.look));
    later(() => { pushAround(me); pushLobby(); pushBans(r); });
    return { ok: true, room: roomState(r) };
  });
  on('room:join', (d, later) => {
    let r;
    if (d.friendId) {
      if (!isFriend(me, String(d.friendId))) return fail('Not on your friends list');
      r = current(String(d.friendId));
    } else r = rooms.get(String(d.code || '').trim().toUpperCase());
    if (!r) return fail('Room not found');
    const err = joinError(r, me);
    if (err) return fail({ Banned: 'You are banned from that room', Locked: 'That room is locked', Full: 'That room is full', 'Friends only': "Only the host's friends can join" }[err]);
    if (!r.players.has(me)) { removePlayer(me); addPlayer(r, me, myLook(d.look)); say(r, nameOf(me) + ' joined'); }
    later(() => pushRoom(r));
    return { ok: true, room: roomState(r) };
  });
  on('room:leave', (d, later) => { const id = me; later(() => removePlayer(id, nameOf(id) + ' left')); });

  function eject(r, id, banned) {
    send(id, 'room:kicked', { by: nameOf(me), banned });
    removePlayer(id, nameOf(id) + (banned ? ' was banned' : ' was kicked'));
  }
  host('room:kick', (r, d) => {
    const id = String(d.id);
    if (id === me || !r.players.has(id)) return fail('Player not found');
    eject(r, id, false);
  });
  host('room:ban', (r, d) => {
    const id = String(d.id);
    if (id === me || !r.players.has(id)) return fail('Player not found');
    r.bans.add(id); eject(r, id, true); pushBans(r);
  });
  host('room:unban', (r, d) => { if (!r.bans.delete(String(d.id))) return fail('Not banned'); pushBans(r); pushAround(me); });
  host('room:lock', (r, d) => { r.locked = !!d.locked; say(r, r.locked ? 'Room locked' : 'Room unlocked'); pushRoom(r); });
  function restart(r) {
    for (const p of r.players.values()) { p.state = null; p.dirty = false; }
    pushRoom(r); // new map/mode must arrive before the reset
    io.to('r:' + r.code).emit('room:reset', {});
  }
  host('room:reset', r => restart(r));
  host('room:settings', (r, d) => {
    if (d.privacy !== undefined) r.privacy = d.privacy === 'friends' ? 'friends' : 'public';
    if (d.map !== undefined || d.mode !== undefined) {
      r.map = int(d.map, 0, MAPS.length - 1, r.map); r.mode = int(d.mode, 0, MODES.length - 1, r.mode);
      fixMode(r); restart(r);
    } else pushRoom(r);
  });

  /* in-race */
  on('player:look', d => {
    const r = current(me); if (!r) return;
    r.players.get(me).look = myLook(d);
    io.to('r:' + r.code).emit('room:state', roomState(r));
  });
  socket.on('car:state', d => { // 25 per second, so not rate-budgeted
    if (!active() || !d || typeof d !== 'object') return;
    const p = current(me)?.players.get(me); if (!p) return;
    p.state = [me, num(d.x), num(d.y), num(d.angle), num(d.velocityX), num(d.velocityY), num(d.driftAngle),
      d.isDrifting ? 1 : 0, Math.floor(num(d.score)), num(d.pp), d.away ? 1 : 0, int(d.dl, 0, 3, 0), d.bo ? 1 : 0];
    p.dirty = true;
  });

  socket.on('disconnect', () => {
    clearInterval(refill);
    if (!active()) return;
    const id = me;
    sessions.delete(id);
    const r = current(id);
    if (r) {
      const p = r.players.get(id);
      p.offline = true; p.dirty = false;
      p.timer = setTimeout(() => removePlayer(id, nameOf(id) + ' left'), HOLD_MS);
      pushRoom(r);
    }
    pushAround(id); pushStats();
  });
});

// snapshot broadcast, 25 times per second
setInterval(() => {
  const t = Date.now();
  for (const r of rooms.values()) {
    const s = [];
    for (const p of r.players.values()) if (p.dirty && !p.offline) { s.push(p.state); p.dirty = false; }
    if (!s.length) continue;
    io.to('r:' + r.code).volatile.emit('snap', { t, s });
    io.to('spec:' + r.code).volatile.emit('snap', { t, s });
  }
}, 40);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flush(); process.exit(0); });
server.listen(PORT, '0.0.0.0', () => console.log('Sunset Drift server on port ' + PORT));
