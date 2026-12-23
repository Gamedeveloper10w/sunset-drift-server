// Staff accounts, permissions, reports, bans, logs, spectating. All checks happen here, never in the browser.
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const RANK = { moderator: 1, admin: 2, owner: 3 };
const USER_RE = /^[a-z0-9_]{3,20}$/i, DAY = 864e5, MOD_MAX_HOURS = 168, TAG_DAYS = 30;

module.exports = ({ io, DATA_DIR, profiles, sessions, rooms, roomState, lobbyList, removePlayer, nameOf }) => {
  const FILE = path.join(DATA_DIR, 'staff.json');
  let db = { staff: {}, bans: {}, reports: [], logs: [], secret: crypto.randomBytes(32).toString('hex') };
  try { Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8'))); }
  catch (e) { if (e.code !== 'ENOENT') { console.error('staff.json unreadable, stopping so bans are not overwritten:', e.message); process.exit(1); } }
  const save = () => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('Save failed:', e.message); } };
  save();
  const owner = String(process.env.OWNER_USERNAME || 'owner').toLowerCase(), ownerPw = process.env.OWNER_PASSWORD || '';
  if (ownerPw.length < 12) console.warn('Staff login is OFF: set OWNER_PASSWORD (12+ characters).');
  const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32);
  const same = (a, b) => crypto.timingSafeEqual(a, b);
  const sha = s => crypto.createHash('sha256').update(s).digest();
  const roleOf = u => !u ? null : u === owner ? (ownerPw.length >= 12 ? 'owner' : null) : db.staff[u]?.role || null;
  const staffRole = socket => {
    const u = socket.staff?.user;
    // a changed password or removed account ends the session at once
    return u && (u === owner || db.staff[u]?.hash === socket.staff.hash) ? roleOf(u) : null;
  };
  const log = (actor, action, target = '', detail = '') => { db.logs.unshift({ t: Date.now(), actor, role: roleOf(actor) || '', action, target, detail }); db.logs.length = Math.min(db.logs.length, 1000); save(); };

  /* network tags: a keyed hash, never the raw address */
  const ip = s => String(s.handshake?.headers['x-forwarded-for'] || s.handshake?.address || '').split(',')[0].trim();
  const tag = s => ip(s) ? crypto.createHmac('sha256', db.secret).update(ip(s)).digest('hex') : '';
  const lastTag = new Map(); // memory only
  function prune() {
    const now = Date.now(); let changed = false;
    for (const [id, b] of Object.entries(db.bans)) {
      if (b.until && b.until <= now) { delete db.bans[id]; changed = true; }
      else if (b.tag && now - b.at > TAG_DAYS * DAY) { b.tag = ''; changed = true; }
    }
    if (changed) save();
  }
  function banned(id) {
    prune();
    const b = db.bans[id];
    return b ? 'Banned: ' + b.reason + (b.until ? ' (until ' + new Date(b.until).toUTCString() + ')' : ' (permanent)') : '';
  }
  function addReport(by, target, reason, note) {
    db.reports.unshift({ rid: crypto.randomBytes(6).toString('hex'), t: Date.now(), by, byName: by === 'system' ? 'System' : nameOf(by), target, targetName: nameOf(target), reason, note, open: true });
    db.reports.length = Math.min(db.reports.length, 500); save();
  }
  // a new profile on a banned player's network is flagged for a human, not blocked (homes and schools share networks)
  function seen(id, socket, isNew) {
    const t = tag(socket); lastTag.set(id, t); prune();
    const match = isNew && t && Object.entries(db.bans).find(([, b]) => b.tag === t);
    if (match) addReport('system', id, 'Possible ban evasion', 'New profile on the same network as banned player ' + match[0]);
  }

  const tries = new Map(); // login and report limits
  function limit(key, max, ms) {
    const now = Date.now(), list = (tries.get(key) || []).filter(t => now - t < ms);
    if (list.length >= max) return false;
    list.push(now); tries.set(key, list); return true;
  }
  setInterval(() => { for (const [k, l] of tries) if (!l.some(t => Date.now() - t < 36e5)) tries.delete(k); prune(); }, 6e5).unref();

  function attach(socket, on, me) {
    const fail = error => ({ ok: false, error });
    on('staff:login', d => {
      const user = String(d.user || '').toLowerCase(), pw = String(d.password || '').slice(0, 100);
      if (!limit('ip:' + ip(socket), 8, 9e5) || !limit('all', 30, 6e4)) return fail('Too many attempts, wait 15 minutes');
      let ok = false;
      if (user === owner) ok = ownerPw.length >= 12 && same(sha(pw), sha(ownerPw));
      else if (db.staff[user]) ok = same(scrypt(pw, db.staff[user].salt), Buffer.from(db.staff[user].hash, 'hex'));
      if (!ok) return fail('Wrong username or password');
      socket.staff = { user, hash: db.staff[user]?.hash }; log(user, 'login');
      return { ok: true, role: roleOf(user), user };
    }, true);
    on('staff:logout', () => { socket.staff = null; for (const r of [...socket.rooms]) if (String(r).startsWith('spec:')) socket.leave(r); }, true);

    // every staff action re-checks the role on the server
    const staff = (ev, min, fn) => on(ev, d => {
      const role = staffRole(socket);
      if (!role || RANK[role] < RANK[min]) return fail('Not allowed');
      return fn(d, socket.staff.user, role);
    }, true);

    staff('staff:data', 'moderator', (d, user, role) => {
      prune();
      return {
        ok: true, role,
        players: [...sessions.keys()].map(id => ({ id, name: nameOf(id) })),
        rooms: [...rooms.values()].map(r => ({ code: r.code, name: r.name, players: r.players.size, privacy: r.privacy })),
        reports: db.reports.filter(r => r.open).slice(0, 100),
        bans: Object.entries(db.bans).map(([id, b]) => ({ id, name: nameOf(id), reason: b.reason, until: b.until, by: b.by })),
        logs: RANK[role] >= 2 ? db.logs.slice(0, 100) : [],
        staff: role === 'owner' ? Object.entries(db.staff).map(([u, s]) => ({ user: u, role: s.role })) : []
      };
    });
    staff('staff:ban', 'moderator', (d, user, role) => {
      const id = String(d.id), reason = String(d.reason || '').trim().slice(0, 120), hours = +d.hours || 0;
      if (!profiles.has(id)) return fail('Unknown Player ID');
      if (!reason) return fail('A reason is required');
      if (hours < 0 || hours > 8760) return fail('Hours must be 0 (permanent) to 8760');
      if (role === 'moderator' && (!hours || hours > MOD_MAX_HOURS)) return fail('Moderators can ban for up to 168 hours');
      if (db.bans[id] && db.bans[id].rank > RANK[role]) return fail('Banned by higher staff');
      db.bans[id] = { reason, until: hours ? Date.now() + hours * 36e5 : 0, by: user, rank: RANK[role], at: Date.now(), tag: lastTag.get(id) || '' };
      const s = sessions.get(id);
      if (s) { s.emit('room:kicked', { by: 'staff', banned: true }); s.emit('notice', { text: banned(id) }); }
      removePlayer(id, nameOf(id) + ' was banned by staff');
      s?.disconnect(true);
      log(user, 'ban', id, (hours ? hours + 'h: ' : 'permanent: ') + reason);
    });
    staff('staff:unban', 'moderator', (d, user, role) => {
      const b = db.bans[String(d.id)];
      if (!b) return fail('Not banned');
      if (b.rank > RANK[role] || (role === 'moderator' && !b.until)) return fail('Not allowed');
      delete db.bans[String(d.id)]; log(user, 'unban', String(d.id));
    });
    staff('staff:resolve', 'moderator', (d, user) => {
      const r = db.reports.find(x => x.rid === d.rid && x.open);
      if (!r) return fail('Report not found');
      r.open = false; log(user, 'resolve report', r.target, r.reason);
    });
    staff('staff:set', 'owner', (d, user) => {
      const u = String(d.user || '').toLowerCase(), pw = String(d.password || '');
      if (!USER_RE.test(u) || u === owner) return fail('Pick a 3-20 character username (not the owner)');
      if (d.role === 'none') delete db.staff[u];
      else {
        if (!['admin', 'moderator'].includes(d.role)) return fail('Role must be admin or moderator');
        if (pw.length < 12 || pw.length > 100) return fail('Password must be 12-100 characters');
        const salt = crypto.randomBytes(16).toString('hex');
        db.staff[u] = { role: d.role, salt, hash: scrypt(pw, salt).toString('hex') };
      }
      log(user, 'set staff', u, d.role);
    });
    staff('staff:spectate', 'admin', (d, user) => {
      for (const r of [...socket.rooms]) if (String(r).startsWith('spec:')) socket.leave(r);
      if (!d.code) return { ok: true };
      const r = rooms.get(String(d.code));
      if (!r) return fail('Room not found');
      socket.join('spec:' + r.code); log(user, 'spectate', r.code);
      return { ok: true, room: roomState(r) };
    });

    on('report', d => {
      const by = me(), id = String(d.id), REASONS = ['Cheating', 'Harassment', 'Offensive name', 'Other'];
      if (!profiles.has(id) || id === by) return fail('Unknown player');
      if (!REASONS.includes(d.reason)) return fail('Pick a reason');
      if (!limit('rt:' + by + id, 1, 6e5) || !limit('r:' + by, 5, 36e5) || !limit('rip:' + ip(socket), 15, 36e5)) return fail('You already reported recently');
      addReport(by, id, d.reason, String(d.note || '').slice(0, 200));
    });
  }
  return { attach, banned, seen, isStaff: socket => !!staffRole(socket) };
};
