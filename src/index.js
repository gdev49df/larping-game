import { DurableObject } from 'cloudflare:workers';
import { judge } from './judge.js';

const ROUND_MS = 45000;
const FRAMES_WAIT_MS = 8000;
const MAX_FRAMES = 3;
const BAN_REPORTS = 3;
const REACTIONS = 5;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return new Response('forbidden', { status: 403 });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('upgrade required', { status: 426 });
      return env.HUB.get(env.HUB.idFromName('main')).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

// Один Durable Object: игроки, очередь, матчи, рейтинг
export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players(id TEXT PRIMARY KEY, name TEXT, country TEXT,
      pts INTEGER DEFAULT 0, wins INTEGER DEFAULT 0, games INTEGER DEFAULT 0, coins INTEGER DEFAULT 0, banned INTEGER DEFAULT 0)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS reports(target TEXT, reporter TEXT, at INTEGER, PRIMARY KEY(target, reporter))');
    this.online = new Map(); // id -> клиент
    this.queue = new Map();  // код комнаты ('' = общая очередь) -> клиент
  }

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const c = { ws: server, country: request.cf?.country || '', id: null, match: null, room: null, last: 0 };
    let chain = Promise.resolve();
    server.addEventListener('message', e => {
      chain = chain.then(() => this.onMessage(c, e.data)).catch(err => console.log(err.stack));
    });
    const gone = () => this.drop(c);
    server.addEventListener('close', gone);
    server.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(c, msg) { try { c.ws.send(JSON.stringify(msg)); } catch {} }
  row(id) { return this.sql.exec('SELECT * FROM players WHERE id=?', id).toArray()[0]; }
  card(id) { const { name, country, pts, wins, games, coins } = this.row(id); return { name, country, pts, wins, games, coins }; }

  async onMessage(c, data) {
    if (typeof data !== 'string' || data.length > 600000) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'hello') return this.hello(c, m);
    if (!c.id || this.online.get(c.id) !== c) return;
    const match = c.match;
    const other = match?.players.find(p => p !== c);

    switch (m.t) {
      case 'find': return this.find(c, String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8));
      case 'cancel': return this.unqueue(c);
      case 'signal': if (other) this.send(other, { t: 'signal', data: m.data }); return;
      case 'react': {
        const now = Date.now();
        if (!other || now - c.last < 300 || !(m.i >= 0 && m.i < REACTIONS)) return;
        c.last = now;
        return this.send(other, { t: 'react', i: m.i | 0 });
      }
      case 'frames': {
        if (!match || match.over || match.frames.has(c.id) || !Array.isArray(m.frames)) return;
        const frames = m.frames.slice(0, MAX_FRAMES)
          .filter(f => typeof f === 'string' && f.startsWith('data:image/jpeg;base64,') && f.length < 180000);
        match.frames.set(c.id, frames);
        if (match.frames.size === 2) this.verdict(match);
        return;
      }
      case 'report': {
        if (!other) return;
        this.sql.exec('INSERT OR IGNORE INTO reports VALUES(?,?,?)', other.id, c.id, Date.now());
        const { n } = this.sql.exec('SELECT COUNT(*) n FROM reports WHERE target=?', other.id).one();
        if (n >= BAN_REPORTS) this.ban(other.id);
        return this.end(match, c);
      }
      case 'leave': if (match) this.end(match, c); return this.unqueue(c);
      case 'top': return this.send(c, { t: 'top', list: this.sql.exec(
        'SELECT name, country, pts, wins FROM players WHERE banned=0 AND games>0 ORDER BY pts DESC LIMIT 20').toArray() });
    }
  }

  async hello(c, m) {
    if (c.id || typeof m.token !== 'string' || m.token.length < 20 || m.token.length > 80) return;
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m.token));
    const id = [...new Uint8Array(hash)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
    const name = String(m.name || '').replace(/[^\p{L}\p{N}_ .-]/gu, '').trim().slice(0, 16) || 'player';
    this.sql.exec(`INSERT INTO players(id,name,country) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, country=excluded.country`, id, name, c.country);
    if (this.row(id).banned) return this.send(c, { t: 'banned' });
    const old = this.online.get(id);
    if (old) { this.drop(old); this.send(old, { t: 'replaced' }); try { old.ws.close(4000, 'replaced'); } catch {} }
    c.id = id;
    this.online.set(id, c);
    const ice = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
    if (this.env.TURN_URL) ice.push({ urls: this.env.TURN_URL, username: this.env.TURN_USER, credential: this.env.TURN_PASS });
    this.send(c, { t: 'me', me: this.card(id), ice, online: this.online.size });
  }

  find(c, room) {
    if (c.match) return;
    this.unqueue(c);
    const wait = this.queue.get(room);
    if (!wait) {
      c.room = room;
      this.queue.set(room, c);
      return this.send(c, { t: 'waiting' });
    }
    this.queue.delete(room);
    wait.room = null;
    const match = { players: [wait, c], frames: new Map(), over: false, judging: false, timers: [] };
    wait.match = c.match = match;
    match.players.forEach((p, i) => {
      const o = match.players[1 - i];
      this.send(p, { t: 'match', initiator: i === 0, me: this.card(p.id), foe: this.card(o.id), ms: ROUND_MS });
    });
    match.timers.push(setTimeout(() => this.verdict(match), ROUND_MS + FRAMES_WAIT_MS));
  }

  unqueue(c) {
    if (c.room !== null && this.queue.get(c.room) === c) this.queue.delete(c.room);
    c.room = null;
  }

  async verdict(match) {
    if (match.over || match.judging) return;
    match.judging = true;
    match.players.forEach(p => this.send(p, { t: 'court' }));
    let results;
    try {
      results = await Promise.all(match.players.map(p => judge(this.env, match.frames.get(p.id) || [])));
    } catch {
      if (!match.over) { match.players.forEach(p => this.send(p, { t: 'void' })); this.close(match); }
      return;
    }
    if (match.over) return; // кто-то вышел, пока судья думал

    if (results.some(r => r.unsafe)) {
      match.players.forEach((p, i) => {
        if (results[i].unsafe) {
          this.sql.exec('INSERT OR IGNORE INTO reports VALUES(?,?,?)', p.id, `ai-${Date.now()}`, Date.now());
          const { n } = this.sql.exec('SELECT COUNT(*) n FROM reports WHERE target=?', p.id).one();
          if (n >= BAN_REPORTS) this.ban(p.id);
        }
        this.send(p, { t: 'void', unsafe: true });
      });
      return this.close(match);
    }

    match.players.forEach((p, i) => {
      const mine = results[i], foe = results[1 - i];
      const outcome = mine.score > foe.score ? 'win' : mine.score < foe.score ? 'lose' : 'draw';
      const reward = { win: [100, 50], draw: [40, 20], lose: [-40, 5] }[outcome];
      const before = this.row(p.id).pts;
      this.sql.exec('UPDATE players SET pts=MAX(0,pts+?), coins=coins+?, wins=wins+?, games=games+1 WHERE id=?',
        reward[0], reward[1], outcome === 'win' ? 1 : 0, p.id);
      const me = this.card(p.id);
      this.send(p, { t: 'result', outcome, mine, foe, delta: me.pts - before, coins: reward[1], me });
    });
    this.close(match);
  }

  ban(id) { this.sql.exec('UPDATE players SET banned=1 WHERE id=?', id); const c = this.online.get(id); if (c) this.send(c, { t: 'banned' }); }

  close(match) {
    match.over = true;
    match.timers.forEach(clearTimeout);
    match.frames.clear();
    match.players.forEach(p => { if (p.match === match) p.match = null; });
  }

  // досрочный выход: вышедший теряет очки, соперник получает победу без суда
  end(match, quitter) {
    if (match.over) return;
    const other = match.players.find(p => p !== quitter);
    this.sql.exec('UPDATE players SET pts=MAX(0,pts-40), games=games+1 WHERE id=?', quitter.id);
    this.close(match);
    this.send(quitter, { t: 'quit', me: this.card(quitter.id) });
    this.send(other, { t: 'foeleft', me: this.card(other.id) });
  }

  drop(c) {
    this.unqueue(c);
    if (c.match) this.end(c.match, c);
    if (c.id && this.online.get(c.id) === c) this.online.delete(c.id);
  }
}
