import { T } from './i18n.js';

const $ = id => document.getElementById(id);
const EMOJI = ['❤️', '😂', '🔥', '💸', '😎'];
const store = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
let lang = store.get('lang') || (navigator.language.startsWith('ru') || navigator.language.startsWith('kk') ? 'ru' : 'en');
let token = store.get('token');
if (!token) { token = crypto.randomUUID(); store.set('token', token); }

let ws, me, ice, stream, pc, facing = 'environment', frames = [], timers = [], screen = 'start', inMatch = false, room = '', pendingIce = [], signalChain = Promise.resolve(), lastResult;
const t = k => T[lang][k];
const rank = pts => t('ranks')[[300, 800, 1600, 3000].filter(x => pts >= x).length];
const flag = c => /^[A-Z]{2}$/.test(c) ? String.fromCodePoint(...[...c].map(x => 127397 + x.charCodeAt())) : '🏳️';
const send = m => ws?.readyState === 1 && ws.send(JSON.stringify(m));

function show(name) {
  screen = name;
  for (const s of document.querySelectorAll('main>section')) s.hidden = s.id !== 's-' + name;
}
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => $('toast').hidden = true, 3500);
}
function applyLang() {
  document.documentElement.lang = lang;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const el of document.querySelectorAll('[data-ph]')) el.placeholder = t(el.dataset.ph);
  $('lang').textContent = lang === 'ru' ? 'EN' : 'RU';
  if (me) profile(me);
  if (lastResult) renderResult(lastResult);
}
function profile(p) {
  me = p;
  $('myName').textContent = `${flag(p.country)} ${p.name}`;
  $('myRank').textContent = rank(p.pts);
  $('myStats').textContent = `${p.pts} ${t('pts')}, ${p.wins} ${t('wins')}, ${p.games} ${t('games')}`;
  $('coins').textContent = `${p.coins} ${t('coins')}`; $('coins').hidden = false;
}

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => send({ t: 'hello', token, name: $('name').value });
  ws.onmessage = e => onMessage(JSON.parse(e.data));
  ws.onclose = e => {
    if (e.code === 4000) return;
    stopMatch(); show('start'); toast(t('offline'));
  };
}

const handlers = {
  me: m => { ice = m.ice; profile(m.me); show('lobby'); },
  waiting: () => { show('wait'); $('roomHint').textContent = room ? t('roomHint') + room : ''; },
  match: startMatch,
  signal: m => { signalChain = signalChain.then(() => onSignal(m.data)).catch(console.warn); },
  react: m => fly(m.i),
  court: () => { sendFrames(); $('court').hidden = false; $('leave').disabled = false; },
  result: m => { profile(m.me); stopMatch(); lastResult = m; renderResult(m); show('result'); },
  void: m => { stopMatch(); show('lobby'); toast(t(m.unsafe ? 'unsafe' : 'void')); },
  foeleft: m => { profile(m.me); stopMatch(); show('lobby'); toast(t('foeleft')); },
  quit: m => { profile(m.me); stopMatch(); show('lobby'); toast(t('quit')); },
  banned: () => { stopMatch(); show('start'); toast(t('banned')); },
  replaced: () => { stopMatch(); show('start'); toast(t('replaced')); },
  top: m => $('topList').replaceChildren(...m.list.map(p => {
    const li = document.createElement('li');
    li.textContent = `${flag(p.country)} ${p.name} — ${p.pts} ${t('pts')}`;
    return li;
  })),
};
function onMessage(m) { handlers[m.t]?.(m); }

async function openCamera() {
  const next = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: 640 }, height: { ideal: 854 } }, audio: !stream,
  });
  const audio = next.getAudioTracks()[0] || stream?.getAudioTracks()[0];
  stream?.getVideoTracks().forEach(x => x.stop());
  stream = new MediaStream([next.getVideoTracks()[0], ...(audio ? [audio] : [])]);
  $('local').srcObject = stream;
  const sender = pc?.getSenders().find(s => s.track?.kind === 'video');
  await sender?.replaceTrack(stream.getVideoTracks()[0]);
}
async function find(code) {
  room = code;
  try { if (!stream) await openCamera(); } catch { return toast(t('nocam')); }
  send({ t: 'find', room });
}

function startMatch(m) {
  inMatch = true; frames = []; pendingIce = []; lastResult = null;
  show('match');
  $('court').hidden = true;
  $('capMe').textContent = `${flag(m.me.country)} ${m.me.name} · ${rank(m.me.pts)}`;
  $('capFoe').textContent = `${flag(m.foe.country)} ${m.foe.name} · ${rank(m.foe.pts)}`;

  pc = new RTCPeerConnection({ iceServers: ice });
  const peer = pc;
  stream.getTracks().forEach(x => peer.addTrack(x, stream));
  peer.onicecandidate = e => e.candidate && send({ t: 'signal', data: { ice: e.candidate } });
  peer.ontrack = e => { $('remote').srcObject = e.streams[0]; $('remote').play().catch(() => {}); };
  peer.onconnectionstatechange = () => peer.connectionState === 'failed' && toast(t('novideo'));
  if (m.initiator) signalChain = signalChain.then(async () => {
    await peer.setLocalDescription(await peer.createOffer());
    send({ t: 'signal', data: { sdp: peer.localDescription } });
  });

  const end = Date.now() + m.ms;
  const tick = () => {
    const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    $('timer').textContent = left;
    if (!left) { sendFrames(); clearInterval(timers[0]); }
  };
  tick();
  timers = [setInterval(tick, 250), ...[0.2, 0.55, 0.9].map(k => setTimeout(grab, m.ms * k))];
}

async function onSignal(data) {
  if (!pc) return;
  if (data.sdp) {
    await pc.setRemoteDescription(data.sdp);
    for (const c of pendingIce.splice(0)) await pc.addIceCandidate(c);
    if (data.sdp.type === 'offer') {
      await pc.setLocalDescription(await pc.createAnswer());
      send({ t: 'signal', data: { sdp: pc.localDescription } });
    }
  } else if (data.ice) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.ice);
    else pendingIce.push(data.ice);
  }
}

function grab() {
  const v = $('local');
  if (!v.videoWidth || frames.length >= 3) return;
  const k = Math.min(1, 512 / Math.max(v.videoWidth, v.videoHeight));
  const canvas = Object.assign(document.createElement('canvas'), { width: v.videoWidth * k, height: v.videoHeight * k });
  canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
  frames.push(canvas.toDataURL('image/jpeg', 0.65));
}
let sent = false;
function sendFrames() {
  if (sent || !inMatch) return;
  sent = true;
  send({ t: 'frames', frames });
}

function stopMatch() {
  inMatch = false; sent = false;
  timers.forEach(x => { clearTimeout(x); clearInterval(x); });
  pc?.close(); pc = null;
  stream?.getTracks().forEach(x => x.stop()); stream = null;
  $('local').srcObject = $('remote').srcObject = null;
}

function renderResult(m) {
  $('resTitle').textContent = t(m.outcome);
  $('scoreMe').textContent = m.mine.score.toFixed(1);
  $('scoreFoe').textContent = m.foe.score.toFixed(1);
  $('sayMe').textContent = m.mine[lang];
  $('sayFoe').textContent = m.foe[lang];
  $('resReward').textContent = `${m.delta >= 0 ? '+' : ''}${m.delta} ${t('pts')} · +${m.coins} ${t('coins')} · ${rank(m.me.pts)}`;
  if (screen !== 'result' && m.outcome === 'win') for (let i = 0; i < 14; i++) setTimeout(() => fly(3), i * 90);
}
function fly(i) {
  const el = Object.assign(document.createElement('div'), { className: 'fly', textContent: EMOJI[i] || '' });
  el.style.left = 8 + Math.random() * 80 + 'vw';
  document.body.append(el);
  setTimeout(() => el.remove(), 1700);
}

EMOJI.forEach((e, i) => {
  const b = Object.assign(document.createElement('button'), { textContent: e });
  b.onclick = () => { send({ t: 'react', i }); fly(i); };
  $('reacts').append(b);
});
$('name').value = store.get('name') || '';
const ready = () => $('enter').disabled = !($('adult').checked && $('name').value.trim());
$('name').oninput = $('adult').onchange = ready;
$('enter').onclick = () => {
  store.set('name', $('name').value.trim());
  if (ws && ws.readyState < 2) { ws.onclose = null; ws.close(); }
  connect();
};
$('lang').onclick = () => { lang = lang === 'ru' ? 'en' : 'ru'; store.set('lang', lang); applyLang(); };
$('find').onclick = () => find('');
$('join').onclick = () => {
  const code = $('room').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  code ? find(code) : $('room').focus();
};
$('cancel').onclick = () => { send({ t: 'cancel' }); stopMatch(); show('lobby'); };
$('flip').onclick = async () => {
  facing = facing === 'user' ? 'environment' : 'user';
  // iPhone не открывает вторую камеру, пока занята первая
  stream?.getVideoTracks().forEach(x => x.stop());
  try { await openCamera(); } catch { toast(t('nocam')); }
};
$('leave').onclick = () => confirm(t('confirmLeave')) && send({ t: 'leave' });
$('report').onclick = () => confirm(t('confirmReport')) && send({ t: 'report' });
$('again').onclick = () => { lastResult = null; find(room); };
$('home').onclick = () => { lastResult = null; show('lobby'); };
$('topBtn').onclick = () => send({ t: 'top' });

let installEvent;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('install').hidden = false; });
$('install').onclick = () => { installEvent?.prompt(); $('install').hidden = true; };
navigator.serviceWorker?.register('/sw.js');
applyLang(); ready();
