import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js";
import {
  getFirestore,
  doc as fdoc,
  collection as fcol,
  getDoc,
  setDoc,
  updateDoc,
  onSnapshot as fsnap
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js";

// ================= CONFIGURAÇÃO & ESTADO =================
const $ = (id) => document.getElementById(id);

const esc = (str) => String(str).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

const TARGET_POINTS = { 5: 3, 7: 4, 10: 6 };
const ROUND_TIMEOUT = 10000;
const GREEN_MIN_DELAY = 1200;
const GREEN_MAX_DELAY = 7800;
const COUNTDOWN_MS = 10000;
const NEXT_ROUND_GAP = 4000;
const MIN_VALID_MS = 15;

const clean = (s) => String(s).replace(/[^A-Za-z0-9_\-.~:@+]/g, '-');
const avg = (arr) => arr.reduce((x, y) => x + y, 0) / arr.length;
const msH = (v) => `${Math.round(v)} <small>ms</small>`;
const rnd = () => Math.round(GREEN_MIN_DELAY + Math.random() * (GREEN_MAX_DELAY - GREEN_MIN_DELAY));

let db = null;
let uid = '';
let pid = '';
let name = '';
let size = 5;
let view = 'pick';
let joining = 0;
let hbT = 0;
let qAt = 0;
let M = null;

let S = { hist: [], tot: {} };
let lob = { n: '', q: 0, s: 5, hb: 0, m: '', g: '' };
let seen = {};
let done = {};

try {
  name = localStorage.getItem('reflexo.1v1.nome') || '';
} catch (e) {}

const myName = () => (name.trim() || 'Player').slice(0, 16);

// ================= ÁUDIO (WEB AUDIO API) =================
let ac = null;

function initAudio() {
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state === 'suspended') ac.resume();
  } catch (e) {}
}

function note(freq, type, dur, vol, delay = 0) {
  if (!ac) return;
  try {
    const t0 = ac.currentTime + delay;
    const osc = ac.createOscillator();
    const gain = ac.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  } catch (e) {}
}

const sndTap = () => note(420, 'sine', 0.09, 0.1, 0);
const sndEarly = () => {
  note(165, 'sawtooth', 0.2, 0.13, 0);
  note(125, 'sawtooth', 0.25, 0.13, 0.08);
};
const sndPoint = (won) => {
  if (won) {
    note(784, 'triangle', 0.16, 0.14, 0);
    note(1046.5, 'triangle', 0.26, 0.14, 0.09);
  } else {
    note(329.6, 'triangle', 0.2, 0.13, 0);
    note(261.6, 'triangle', 0.3, 0.13, 0.11);
  }
};
const sndWin = () => [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => note(f, 'triangle', 0.3, 0.14, i * 0.09));
const sndLose = () => [392, 349.2, 311.1, 261.6].forEach((f, i) => note(f, 'sawtooth', 0.28, 0.07, i * 0.16));

// ================= UTILITÁRIOS DE UI & FILA =================
let chain = Promise.resolve();
const enqueue = (fn) => (chain = chain.then(fn).catch(() => {}));
const wr = (path, obj) => enqueue(() => db.doc(path).update(obj));

const lobSet = (obj) => {
  Object.assign(lob, obj);
  const copy = Object.assign({}, lob);
  return enqueue(() => db.doc('lobby/' + pid).set(copy));
};

function show(targetView) {
  view = targetView;
  ['pick', 'search', 'match', 'end'].forEach((v) => {
    $('v-' + v).classList.toggle('hd', v !== targetView);
  });
  $('v-match').style.display = targetView === 'match' ? 'flex' : '';
  window.scrollTo(0, 0);
}

function setDisc(kind, main, sub, opts = {}) {
  const disc = $('disc');
  disc.className = `disc disc-${kind}${opts.lose ? ' lose' : ''}`;

  const m = $('dm');
  const s = $('ds');
  m.textContent = main || '';
  s.textContent = sub || '';
  m.className = 'dm' + (opts.m ? ' ' + opts.m : '');
  s.className = 'ds' + (opts.s ? ' ' + opts.s : '');
}

function bar(active) {
  const b = $('barf');
  b.style.transition = 'none';
  b.style.transform = 'scaleX(1)';

  if (active) {
    void b.offsetWidth;
    b.style.transition = `transform ${ROUND_TIMEOUT}ms linear`;
    b.style.transform = 'scaleX(0)';
  }
}

const pressTime = (e) => {
  const now = performance.now();
  const t = e && e.timeStamp;
  return (t && t > 0 && t <= now + 1 && now - t < 500) ? t : now;
};

function offline(msg) {
  const off = $('off');
  off.textContent = msg;
  off.classList.remove('hd');
  $('onl').textContent = 'offline';
}

// ================= ESTATÍSTICAS & TELA INICIAL =================
function when(timestamp) {
  const d = new Date(timestamp);
  const now = new Date();
  const hh = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  if (d.toDateString() === now.toDateString()) return `Hoje · ${hh}`;
  if (d.toDateString() === new Date(now - 86400000).toDateString()) return `Ontem · ${hh}`;
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} · ${hh}`;
}

function renderPick() {
  const T = S.tot;
  const h = S.hist;
  const mw = T.mw || 0;
  const ml = T.ml || 0;
  const md = T.md || 0;
  const tot = mw + ml + md;

  const rate = tot ? Math.round((mw / tot) * 100) : null;
  const circumference = 2 * Math.PI * 34;

  $('rf').setAttribute('stroke-dasharray', `${(circumference * (rate || 0)) / 100} ${circumference}`);
  $('rate').textContent = rate === null ? '--' : `${rate}%`;
  $('pw').textContent = mw;
  $('pl').textContent = ml;
  $('pd').textContent = md;
  $('pn').textContent = tot
    ? `${tot} ${tot === 1 ? 'partida 1v1 disputada' : 'partidas 1v1 disputadas'}`
    : 'Jogue sua primeira partida para ver suas estatísticas.';

  $('sAvg').innerHTML = T.h ? msH(T.sum / T.h) : '--';
  $('sBest').innerHTML = T.best ? msH(T.best) : '--';

  const rr = (T.rw || 0) + (T.rl || 0) + (T.rd || 0);
  $('sRw').innerHTML = rr ? `${T.rw || 0} <small>de ${rr} (${Math.round(((T.rw || 0) / rr) * 100)}%)</small>` : '--';
  $('sErr').innerHTML = T.r ? `${T.e || 0} <small>/</small> ${T.to || 0}` : '--';

  let cur = 0;
  for (let i = h.length - 1; i >= 0 && h[i].w > 0; i--) cur++;

  let best = 0;
  let run = 0;
  h.forEach((x) => {
    run = x.w > 0 ? run + 1 : 0;
    if (run > best) best = run;
  });

  $('sCur').innerHTML = h.length ? `${cur} <small>${cur === 1 ? 'seguida' : 'seguidas'}</small>` : '--';
  $('sMax').innerHTML = h.length ? `${best} <small>${best === 1 ? 'vitória' : 'vitórias'}</small>` : '--';

  $('form').innerHTML = h.slice(-10).map((x) => {
    const cls = x.w > 0 ? 'w' : x.w < 0 ? 'l' : 'd';
    const letter = x.w > 0 ? 'V' : x.w < 0 ? 'D' : 'E';
    return `<span class="dot ${cls}">${letter}</span>`;
  }).join('');

  $('recBox').classList.toggle('hd', !h.length);
  const rec = h.slice(-5).reverse();
  $('recN').textContent = `últimas ${rec.length}`;

  $('rec').innerHTML = rec.map((x) => {
    const cls = x.w > 0 ? 'w' : x.w < 0 ? 'l' : 'd';
    const letter = x.w > 0 ? 'V' : x.w < 0 ? 'D' : 'E';
    return `
      <div class="row">
        <div class="res ${cls}">${letter}</div>
        <div class="a">
          <b>MD${x.s} · ${x.p} × ${x.b}</b>
          <small>vs ${esc(x.o || 'Rival')} · ${when(x.t)}</small>
        </div>
        <div class="z">
          <b>${x.ap != null ? `${x.ap} ms` : '--'}</b>
          <small>sua média</small>
        </div>
      </div>`;
  }).join('');

  [5, 7, 10].forEach((sz) => {
    const m = h.filter((x) => x.s === sz);
    const w = m.filter((x) => x.w > 0).length;
    const losses = m.filter((x) => x.w < 0).length;
    $('o' + sz).textContent = m.length
      ? `${w}V · ${losses}D · ${Math.round((w / m.length) * 100)}% de aproveitamento`
      : 'Nenhuma partida ainda';
  });
}

function goPick() {
  clearTimeout(M && M.wt);
  view = 'pick';
  renderPick();
  show('pick');
}

// ================= MATCHMAKING =================
function search(sz) {
  initAudio();
  size = sz;
  qAt = Date.now();
  joining = 0;
  show('search');

  $('sn').textContent = 'Mande o link para um amigo e peça para ele tocar na mesma série.';
  lobSet({ n: myName(), q: qAt, s: sz, hb: qAt, m: '', g: '' });

  clearInterval(hbT);
  hbT = setInterval(() => {
    if (view === 'search') lobSet({ hb: Date.now() });
  }, 6000);
}

function cancelSearch() {
  clearInterval(hbT);
  lobSet({ q: 0, m: '', g: '' });
  goPick();
}

function onLobby(snap) {
  const now = Date.now();
  const docs = [];

  snap.docs.forEach((d) => {
    const x = d.data();
    const o = seen[d.id];
    if (!o || o.hb !== x.hb) seen[d.id] = { hb: x.hb, at: now };
    docs.push(Object.assign({ id: d.id }, x));
  });

  const qd = docs.filter((x) => x.q > 0 && now - seen[x.id].at < 16000);
  $('onl').textContent = qd.length
    ? `${qd.length} ${qd.length === 1 ? 'jogador na fila' : 'jogadores na fila'}`
    : 'ninguém na fila agora';

  if (view !== 'search' || joining) return;

  const guestInvite = docs.find((x) => x.id !== pid && x.g === pid && x.m && !x.q && !done[x.m]);
  if (guestInvite) {
    joining = 1;
    joinGuest(guestInvite.m);
    return;
  }

  const queueList = qd
    .filter((x) => x.s === size)
    .sort((a, b) => a.q - b.q || (a.id < b.id ? -1 : 1));

  const idx = queueList.findIndex((x) => x.id === pid);
  if (idx < 0 || idx % 2 || !queueList[idx + 1]) return;

  joining = 1;
  createMatch(queueList[idx + 1]);
}

async function createMatch(opponent) {
  const mid = clean(`${pid}_${qAt}_${opponent.id}`);
  const md = {
    h: pid,
    g: opponent.id,
    hn: myName(),
    gn: opponent.n || 'Rival',
    s: size,
    t: TARGET_POINTS[size],
    ph: 'wait',
    n: 0,
    d: 0
  };

  try {
    await db.doc('matches/' + mid).set(md);
    await lobSet({ q: 0, m: mid, g: opponent.id });
    enterMatch(mid, 'h', md);
  } catch (e) {
    joining = 0;
  }
}

async function joinGuest(mid) {
  try {
    const s = await db.doc('matches/' + mid).get();
    if (!s.exists || s.data().ph !== 'wait') {
      done[mid] = 1;
      joining = 0;
      return;
    }
    await lobSet({ q: 0, m: '', g: '' });
    enterMatch(mid, 'g', s.data());
  } catch (e) {
    joining = 0;
  }
}

// ================= LÓGICA DA PARTIDA =================
function enterMatch(mid, role, md) {
  clearInterval(hbT);
  done[mid] = 1;
  joining = 0;

  const opp = role === 'h' ? md.g : md.h;
  M = {
    mid,
    role,
    opp,
    on: role === 'h' ? md.gn : md.hn,
    t: md.t,
    s: md.s,
    ln: 0,
    cd: 0,
    sched: {},
    shown: {},
    ended: 0,
    P: {},
    D: md,
    ph: '',
    saved: 0
  };

  const me = myName();
  show('match');
  $('nmm').textContent = me;
  $('avm').textContent = me[0].toUpperCase();
  $('nmo').textContent = M.on;
  $('avo').textContent = (M.on[0] || '?').toUpperCase();
  $('rnl').textContent = M.on;
  $('chip').textContent = 'MD' + md.s;
  $('pm').textContent = 0;
  $('po').textContent = 0;
  $('resbox').classList.add('is-hidden');
  bar(false);

  setDisc('idle', 'CONECTANDO', 'Aguardando o oponente entrar…');

  const m = M;
  m.un = [
    db.doc('matches/' + mid).onSnapshot((s) => {
      if (M === m && s.exists) {
        m.D = s.data();
        ev();
      }
    }),
    db.collection('matches/' + mid + '/p').onSnapshot((sn) => {
      if (M !== m) return;
      m.P = {};
      sn.docs.forEach((d) => { m.P[d.id] = d.data(); });
      ev();
    })
  ];

  enqueue(() => db.doc(`matches/${mid}/p/${pid}`).set({ n: me, j: 1, l: 0, r: {} }));

  m.wt = setTimeout(() => {
    if (M === m && m.D.ph === 'wait') {
      leaveMatch();
      search(size);
    }
  }, 25000);
}

function ev() {
  const m = M;
  if (!m || m.ended) return;

  const D = m.D;
  const P = m.P;
  const me = P[pid];
  const op = P[m.opp];

  if (op && op.l) {
    finish(true);
    return;
  }

  if (D.ph === 'wait') {
    if (m.role === 'h' && me && op && me.j && op.j && !m.cdw) {
      m.cdw = 1;
      clearTimeout(m.wt);
      wr('matches/' + m.mid, { ph: 'cd' });
    }
    return;
  }

  clearTimeout(m.wt);
  if (D.ph === 'cd' && !m.cd) startCd();
  if (D.ph === 'rd' && D.n > m.ln) startRound(D.n, D.d);

  // Calcula pontuação a partir dos resultados dos dois jogadores
  let a = 0;
  let b = 0;
  let n = 0;

  for (n = 1; n <= D.n; n++) {
    const x = me && me.r && me.r[n];
    const y = op && op.r && op.r[n];
    if (!x || !y) break;
    const outcome = out(x, y);
    if (outcome > 0) a++;
    else if (outcome < 0) b++;
  }

  const dn = n - 1;
  $('pm').textContent = a;
  $('po').textContent = b;

  if (dn >= 1 && dn === D.n && !m.shown[dn]) {
    m.shown[dn] = 1;
    showRes(dn, me.r[dn], op.r[dn], a, b);

    const over = a >= m.t || b >= m.t || dn >= m.t * 4;
    if (over) {
      m.et = setTimeout(() => finish(false), 3200);
    } else if (m.role === 'h') {
      m.nt = setTimeout(() => {
        if (M === m && !m.ended) {
          wr('matches/' + m.mid, { ph: 'rd', n: dn + 1, d: rnd() });
        }
      }, NEXT_ROUND_GAP);
    }
  }
}

function out(x, y) {
  const xh = x.k === 'hit';
  const yh = y.k === 'hit';
  if (xh && yh) return x.ms < y.ms ? 1 : x.ms > y.ms ? -1 : 0;
  return xh ? 1 : yh ? -1 : 0;
}

function startCd() {
  const m = M;
  m.cd = performance.now();
  m.rph = 'CD';
  setDisc('idle', '10', 'A PARTIDA COMEÇA EM', { m: 'big' });

  clearInterval(m.ci);
  m.ci = setInterval(() => {
    if (M !== m) return clearInterval(m.ci);

    const left = COUNTDOWN_MS - (performance.now() - m.cd);
    if (left > 0) {
      const s = String(Math.ceil(left / 1000));
      if ($('dm').textContent !== s) {
        $('dm').textContent = s;
        sndTap();
      }
      return;
    }

    clearInterval(m.ci);
    setDisc('idle', 'PREPARE-SE', 'Sincronizando…');
    if (m.role === 'h') {
      wr('matches/' + m.mid, { ph: 'rd', n: 1, d: rnd() });
    }
  }, 100);
}

function startRound(n, d) {
  const m = M;
  m.ln = n;
  m.rph = 'WAIT';
  m.green = 0;
  m.rs = performance.now();
  m.goAt = m.rs + d;

  $('resbox').classList.add('is-hidden');
  setDisc('waiting', '', '');
  bar(true);
  sndTap();

  clearTimeout(m.rt);
  m.rt = setTimeout(() => {
    if (['WAIT', 'ARM', 'GO'].includes(m.rph)) {
      endRound(null, 'timeout');
    }
  }, ROUND_TIMEOUT);

  cancelAnimationFrame(m.raf);
  m.raf = requestAnimationFrame(frame);
}

function frame(ts) {
  const m = M;
  if (!m) return;
  m.raf = 0;

  if (!['WAIT', 'ARM', 'GO'].includes(m.rph)) return;

  if (m.rph === 'WAIT' && ts >= m.goAt) {
    setDisc('ready', '', '');
    m.rph = 'ARM';
  } else if (m.rph === 'ARM') {
    m.green = ts;
    m.rph = 'GO';
  }

  m.raf = requestAnimationFrame(frame);
}

function press(e) {
  const m = M;
  if (!m) return;

  if (m.rph === 'WAIT' || m.rph === 'ARM') {
    endRound(null, 'early');
    return;
  }

  if (m.rph !== 'GO' || !m.green) return;

  const delta = pressTime(e) - m.green;
  if (delta < MIN_VALID_MS) {
    endRound(null, 'early');
  } else {
    endRound(Math.round(delta), 'hit');
  }
}

function endRound(ms, k) {
  const m = M;
  m.rph = 'DONE';
  clearTimeout(m.rt);
  cancelAnimationFrame(m.raf);
  bar(false);

  const n = m.ln;
  const r = k === 'hit' ? { k, ms } : { k, ms: 0 };
  wr(`matches/${m.mid}/p/${pid}`, { r: { [n]: r } });

  if (k === 'hit') {
    setDisc('result', String(ms), 'ms · aguardando rival…', { m: 'rs', s: 'rs' });
  } else {
    const label = k === 'early' ? 'CEDO DEMAIS!' : 'TEMPO ESGOTADO';
    setDisc('early', label, 'Aguardando rival…', { m: 'am', s: 'am' });
    sndEarly();
  }
}

function showRes(n, x, y, a, b) {
  const m = M;
  const outcome = out(x, y);
  const cell = (r) => r.k === 'hit'
    ? msH(r.ms)
    : `<em>${r.k === 'early' ? 'Cedo demais' : 'Não clicou'}</em>`;

  if (x.k === 'hit') {
    setDisc('result', String(x.ms), 'ms', { m: 'rs', s: 'rs', lose: outcome < 0 });
  }

  $('rm').innerHTML = cell(x);
  $('ro').innerHTML = cell(y);
  $('rcm').classList.toggle('won', outcome > 0);
  $('rco').classList.toggle('won', outcome < 0);

  const v = $('verd');
  v.className = 'verd ' + (outcome > 0 ? 'win' : outcome < 0 ? 'lose' : 'draw');

  if (outcome > 0) {
    v.textContent = y.k === 'hit'
      ? `Você levou o ponto · ${y.ms - x.ms} ms à frente`
      : 'Você levou o ponto';
  } else if (outcome < 0) {
    v.textContent = x.k === 'hit'
      ? `${m.on} levou o ponto · ${x.ms - y.ms} ms à frente`
      : `${m.on} levou o ponto`;
  } else {
    v.textContent = 'Ninguém pontuou';
  }

  $('resbox').classList.remove('is-hidden');
  const over = a >= m.t || b >= m.t || n >= m.t * 4;
  $('nx').textContent = over ? 'Fim da série…' : 'Próxima rodada em instantes…';
  sndPoint(outcome > 0);
}

function finish(walkover) {
  const m = M;
  if (!m || m.ended) return;
  m.ended = 1;

  clearTimeout(m.nt);
  clearTimeout(m.et);
  clearTimeout(m.rt);
  clearInterval(m.ci);
  cancelAnimationFrame(m.raf);

  const me = m.P[pid] || { r: {} };
  const op = m.P[m.opp] || { r: {} };

  let a = 0;
  let b = 0;
  const rows = [];
  const mine = [];
  const theirs = [];

  for (let n = 1; me.r[n] && op.r[n]; n++) {
    const outcome = out(me.r[n], op.r[n]);
    if (outcome > 0) a++;
    else if (outcome < 0) b++;

    rows.push({ n, x: me.r[n], y: op.r[n], o: outcome });
    mine.push(me.r[n]);
    theirs.push(op.r[n]);
  }

  const w = walkover ? 1 : a > b ? 1 : a < b ? -1 : 0;
  const cls = w > 0 ? 'win' : w < 0 ? 'lose' : 'draw';

  const endEl = $('v-end');
  endEl.classList.remove('win', 'lose', 'draw');
  endEl.classList.add(cls);

  $('et').textContent = w > 0 ? 'VITÓRIA' : w < 0 ? 'DERROTA' : 'EMPATE';
  $('es').textContent = walkover
    ? `${m.on} saiu da partida`
    : w > 0
      ? `Você derrotou ${m.on}`
      : w < 0
        ? `${m.on} levou a série`
        : `Série empatada com ${m.on}`;

  $('fa').textContent = a;
  $('fb').textContent = b;
  $('ec').textContent = 'MD' + m.s;

  const mh = mine.filter((r) => r.k === 'hit').map((r) => r.ms);
  const th = theirs.filter((r) => r.k === 'hit').map((r) => r.ms);

  $('c1').innerHTML = mh.length ? msH(avg(mh)) : '--';
  $('c2').innerHTML = th.length ? msH(avg(th)) : '--';
  $('c3').innerHTML = mh.length ? msH(Math.min(...mh)) : '--';
  $('c4').innerHTML = th.length ? msH(Math.min(...th)) : '--';

  const cell = (r) => r.k === 'hit' ? `${r.ms} ms` : r.k === 'early' ? 'Cedo demais' : 'Não clicou';

  $('tbody').innerHTML = rows.map((r) => `
    <tr>
      <td>${r.n}</td>
      <td class="${r.x.k === 'hit' ? '' : 'l'}">${cell(r.x)}</td>
      <td>${cell(r.y)}</td>
      <td class="${r.o > 0 ? 'w' : r.o < 0 ? 'l' : 'd'}">
        ${r.o > 0 ? 'Você' : r.o < 0 ? esc(m.on) : '—'}
      </td>
    </tr>
  `).join('');

  // Atualiza estatísticas persistentes
  const T = S.tot;
  ['mw', 'ml', 'md', 'r', 'h', 'sum', 'e', 'to', 'rw', 'rl', 'rd'].forEach((k) => {
    T[k] = T[k] || 0;
  });

  if (w > 0) T.mw++;
  else if (w < 0) T.ml++;
  else T.md++;

  mine.forEach((r) => {
    T.r++;
    if (r.k === 'hit') {
      T.h++;
      T.sum += r.ms;
      T.best = T.best ? Math.min(T.best, r.ms) : r.ms;
    } else if (r.k === 'early') {
      T.e++;
    } else {
      T.to++;
    }
  });

  rows.forEach((r) => {
    if (r.o > 0) T.rw++;
    else if (r.o < 0) T.rl++;
    else T.rd++;
  });

  S.hist.push({
    t: Date.now(),
    s: m.s,
    p: a,
    b,
    w,
    o: m.on,
    ap: mh.length ? Math.round(avg(mh)) : null
  });
  S.hist = S.hist.slice(-60);

  const snap = JSON.parse(JSON.stringify(S));
  enqueue(() => db.doc(`users/${uid}/data/pvp`).set(snap));

  size = m.s;
  unsub();
  show('end');

  if (w > 0) {
    confetti();
    sndWin();
  } else if (w < 0) {
    sndLose();
  }
}

function unsub() {
  if (!M) return;
  (M.un || []).forEach((fn) => {
    try { fn(); } catch (e) {}
  });
}

function leaveMatch() {
  const m = M;
  if (!m) return;

  clearTimeout(m.wt);
  clearTimeout(m.nt);
  clearTimeout(m.et);
  clearTimeout(m.rt);
  clearInterval(m.ci);
  cancelAnimationFrame(m.raf);
  unsub();

  if (!m.ended) {
    wr(`matches/${m.mid}/p/${pid}`, { l: 1 });
  }
  lobSet({ q: 0, m: '', g: '' });
  M = null;
}

function confetti() {
  const container = $('cf');
  const colors = ['#fbbf24', '#f59e0b', '#10b981', '#34d399', '#38bdf8', '#fef3c7', '#a78bfa'];
  container.innerHTML = '';

  for (let i = 0; i < 48; i++) {
    const span = document.createElement('span');
    const w = 6 + Math.random() * 5;
    span.style.cssText = `
      left: ${Math.random() * 100}%;
      width: ${w}px;
      height: ${w * 1.7}px;
      background: ${colors[i % colors.length]};
      animation-duration: ${2.6 + Math.random() * 2}s;
      animation-delay: ${Math.random() * 1.2}s;
    `;
    span.style.setProperty('--dx', `${(Math.random() - 0.5) * 120}px`);
    container.appendChild(span);
  }

  setTimeout(() => { container.innerHTML = ''; }, 6200);
}

// ================= EVENTOS DE INTERFACE =================
document.querySelectorAll('.opt').forEach((btn) => {
  btn.addEventListener('click', () => search(parseInt(btn.dataset.s, 10)));
});

$('cancel').addEventListener('click', cancelSearch);

$('disc').addEventListener('pointerdown', (e) => {
  if (e.button > 0) return;
  e.preventDefault();
  if (view === 'match' && M) press(e);
}, { passive: false });

$('again').addEventListener('click', () => {
  leaveMatch();
  search(size);
});

$('change').addEventListener('click', () => {
  leaveMatch();
  goPick();
});

$('stay').addEventListener('click', () => $('modal').classList.add('hd'));

$('leave').addEventListener('click', () => {
  $('modal').classList.add('hd');
  leaveMatch();
  goPick();
});

$('back').addEventListener('click', () => {
  if (view === 'search') cancelSearch();
  else if (view === 'match') $('modal').classList.remove('hd');
  else if (view === 'end') {
    leaveMatch();
    goPick();
  }
});

$('nm').value = name;
$('nm').addEventListener('input', () => {
  name = $('nm').value;
  try {
    localStorage.setItem('reflexo.1v1.nome', name);
  } catch (e) {}
});

window.addEventListener('keydown', (e) => {
  if (view !== 'match' || !M || (e.code !== 'Space' && e.code !== 'Enter')) return;
  e.preventDefault();
  if (!e.repeat) press(e);
});

window.addEventListener('pagehide', () => {
  if (M && !M.ended) {
    try {
      db.doc(`matches/${M.mid}/p/${pid}`).update({ l: 1 });
    } catch (e) {}
  }
});

// ================= INICIALIZAÇÃO FIREBASE =================
const firebaseConfig = {
  apiKey: "AIzaSyCJXQtf2KLHf603_pRG9_mnjAUnrsiSQuo",
  authDomain: "reflexopro-bbc4d.firebaseapp.com",
  projectId: "reflexopro-bbc4d",
  storageBucket: "reflexopro-bbc4d.firebasestorage.app",
  messagingSenderId: "21565125434",
  appId: "1:21565125434:web:777dcd3a417b748bb41603"
};

const flat = (obj, prefix = '', res = {}) => {
  for (const k in obj) {
    const val = obj[k];
    const key = prefix ? `${prefix}.${k}` : k;
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length) {
      flat(val, key, res);
    } else {
      res[key] = val;
    }
  }
  return res;
};

const wrap = (snap) => ({
  id: snap.id,
  exists: snap.exists(),
  data: () => snap.data()
});

renderPick();

(async () => {
  let fs;
  let user;

  try {
    const app = initializeApp(firebaseConfig);
    fs = getFirestore(app);
    user = (await signInAnonymously(getAuth(app))).user;
  } catch (e) {
    offline('Não foi possível conectar ao Firebase. Confira se o login anônimo e o Firestore estão ativados e se o domínio está autorizado.');
    return;
  }

  db = {
    doc: (p) => {
      const ref = fdoc(fs, p);
      return {
        get: async () => wrap(await getDoc(ref)),
        set: (d) => setDoc(ref, d),
        update: (d) => updateDoc(ref, flat(d)),
        onSnapshot: (next, err) => fsnap(ref, (s) => next(wrap(s)), err)
      };
    },
    collection: (p) => {
      const col = fcol(fs, p);
      return {
        onSnapshot: (next, err) => fsnap(col, (s) => next({ docs: s.docs.map(wrap) }), err)
      };
    }
  };

  uid = user.uid;
  pid = clean(uid);

  try {
    const s = await db.doc(`users/${uid}/data/pvp`).get();
    if (s.exists) {
      const d = s.data();
      S = { hist: d.hist || [], tot: d.tot || {} };
    }
  } catch (e) {}

  renderPick();
  document.querySelectorAll('.opt').forEach((btn) => { btn.disabled = false; });
  $('onl').textContent = 'online';

  db.collection('lobby').onSnapshot(
    onLobby,
    () => offline('Conexão com o lobby perdida. Verifique as regras do Firestore e recarregue.')
  );
})();