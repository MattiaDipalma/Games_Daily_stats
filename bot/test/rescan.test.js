import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proto } from 'baileys';
import { Rescan, parseSince } from '../src/rescan.js';

const GROUP = '120363000000000000@g.us';
const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND;
const DAY = 86400;
// 2026-12-07 12:00 UTC
const NOW = 1796644800;

const msg = (id, ts, remoteJid = GROUP) => ({
  key: { remoteJid, id, fromMe: false, participant: '41791111111@s.whatsapp.net' },
  message: { conversation: 'ciao' },
  messageTimestamp: ts,
});

function setup() {
  const logs = [];
  const requests = [];
  const done = [];
  const timers = new Map();
  let nextTimer = 1;
  const rescan = new Rescan({
    getGroupJid: () => GROUP,
    timeZone: 'Europe/Zurich',
    log: (...a) => logs.push(a.join(' ')),
    onDone: (s) => done.push(s),
    pageSize: 50,
    setTimer: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  const sock = {
    fetchMessageHistory: async (count, key, tsMs) => {
      requests.push({ count, key, tsMs });
      return 'req';
    },
  };
  const fireTimers = () => {
    for (const [id, fn] of [...timers]) {
      timers.delete(id);
      fn();
    }
  };
  const tick = () => new Promise((r) => setImmediate(r));
  return { rescan, sock, logs, requests, done, fireTimers, tick };
}

test('observe ricorda solo il messaggio più recente del gruppo', () => {
  const { rescan } = setup();
  assert.equal(rescan.observe(msg('A', NOW - 100)), true);
  assert.equal(rescan.observe(msg('B', NOW - 200)), false);
  assert.equal(rescan.observe(msg('C', NOW, 'altro@g.us')), false);
  assert.equal(rescan.newest.key.id, 'A');
  assert.equal(rescan.observe(msg('D', NOW)), true);
  assert.equal(rescan.newest.key.id, 'D');
});

test('non parte senza un messaggio del gruppo da cui partire', () => {
  const { rescan, sock, requests } = setup();
  assert.equal(rescan.start(sock, { since: '2026-11-04' }), false);
  assert.equal(requests.length, 0);
});

test('chiede le pagine all’indietro finché non raggiunge la data di inizio', async () => {
  const { rescan, sock, requests, done, tick } = setup();
  rescan.observe(msg('NEW', NOW));
  assert.equal(rescan.start(sock, { since: '2026-12-01' }), true);
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].key.id, 'NEW');
  assert.equal(requests[0].tsMs, NOW * 1000);
  assert.equal(requests[0].count, 50);

  // risposte per altre chat o non ON_DEMAND: ignorate
  rescan.onHistory({ syncType: ON_DEMAND, messages: [msg('X', NOW - DAY, 'altro@g.us')] });
  rescan.onHistory({ syncType: proto.HistorySync.HistorySyncType.RECENT, messages: [msg('Y', NOW - DAY)] });
  await tick();
  assert.equal(requests.length, 1);

  // prima pagina: fino a 3 giorni fa → si continua dal messaggio più vecchio
  rescan.onHistory({ syncType: ON_DEMAND, messages: [msg('P1b', NOW - DAY), msg('P1a', NOW - 3 * DAY)] });
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].key.id, 'P1a');
  assert.equal(requests[1].tsMs, (NOW - 3 * DAY) * 1000);

  // seconda pagina: arriva a prima del 1° dicembre → finito
  rescan.onHistory({ syncType: ON_DEMAND, messages: [msg('P2b', NOW - 5 * DAY), msg('P2a', NOW - 8 * DAY)] });
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(rescan.active, null);
  assert.equal(done.length, 1);
  assert.equal(done[0].pages, 2);
  assert.equal(done[0].messages, 4);
  assert.equal(done[0].oldestDate, '2026-11-29');
});

test('si ferma se il telefono non risponde più e suggerisce l’export', async () => {
  const { rescan, sock, done, logs, fireTimers, tick } = setup();
  rescan.observe(msg('NEW', NOW));
  rescan.start(sock, { since: '2026-11-04' });
  await tick();
  rescan.onHistory({ syncType: ON_DEMAND, messages: [msg('P1', NOW - 2 * DAY)] });
  await tick();
  fireTimers();
  assert.equal(rescan.active, null);
  assert.equal(done.length, 1);
  assert.match(done[0].reason, /telefono/);
  assert.ok(logs.some((l) => l.includes('npm run import')));
});

test('si ferma se la richiesta fallisce e si può ripartire', async () => {
  const { rescan, done, tick } = setup();
  rescan.observe(msg('NEW', NOW));
  const failing = { fetchMessageHistory: async () => { throw new Error('offline'); } };
  rescan.start(failing, { since: '2026-11-04' });
  await tick();
  assert.equal(rescan.active, null);
  assert.match(done[0].reason, /offline/);
  assert.equal(rescan.start(failing, { since: '2026-11-04' }), true);
});

test('un secondo avvio durante un ricontrollo viene rifiutato', () => {
  const { rescan, sock } = setup();
  rescan.observe(msg('NEW', NOW));
  assert.equal(rescan.start(sock, { since: '2026-11-04' }), true);
  assert.equal(rescan.start(sock, { since: '2026-11-04' }), false);
});

// ---------------------------------------------------------------------------
// risultati visti durante il ricontrollo

test('il riassunto finale contiene i risultati e i messaggi non riconosciuti visti', async () => {
  const { rescan, sock, done, tick } = setup();
  rescan.observe(msg('NEW', NOW));
  rescan.start(sock, { since: '2026-12-06' });
  await tick();
  rescan.record({ game: 'krillion', puzzle: 1, player: 'A', score: 1 });
  rescan.recordUnrecognized({ player: 'B', date: '2026-12-06', text: 'boh' });
  rescan.onHistory({ syncType: ON_DEMAND, messages: [msg('P1', NOW - 3 * DAY)] });
  await tick();
  assert.equal(done[0].since, '2026-12-06');
  assert.deepEqual(done[0].results.map((r) => r.player), ['A']);
  assert.deepEqual(done[0].unrecognized.map((r) => r.player), ['B']);
  // senza ricontrollo in corso non si registra niente
  rescan.record({ game: 'krillion', puzzle: 2, player: 'C', score: 1 });
  assert.equal(rescan.active, null);
});

test('se il telefono non risponde affatto il motivo lo dice', async () => {
  const { rescan, sock, done, fireTimers, tick } = setup();
  rescan.observe(msg('NEW', NOW));
  rescan.start(sock, { since: '2026-11-04' });
  await tick();
  fireTimers();
  assert.match(done[0].reason, /nessuna risposta/);
});

// ---------------------------------------------------------------------------
// parseSince: argomento del comando "ricontrolla"

const opts = { now: NOW, timeZone: 'Europe/Zurich', startDate: '2026-11-04' };

test('parseSince: senza argomento parte dall’inizio delle statistiche', () => {
  assert.deepEqual(parseSince([], opts), { since: '2026-11-04' });
});

test('parseSince: numero di giorni', () => {
  assert.deepEqual(parseSince(['7'], opts), { since: '2026-12-01' });
  assert.deepEqual(parseSince(['1'], opts), { since: '2026-12-07' });
});

test('parseSince: date in vari formati, anche con "fino al"', () => {
  for (const args of [['2026-11-20'], ['20.11.2026'], ['20/11/2026'], ['20/11'], ['fino', 'al', '20/11'], ['20.11.26']]) {
    assert.deepEqual(parseSince(args, opts), { since: '2026-11-20' }, args.join(' '));
  }
  assert.deepEqual(parseSince(['5/12'], opts), { since: '2026-12-05' });
});

test('parseSince: una data prima dell’inizio viene portata all’inizio', () => {
  const res = parseSince(['01/10/2026'], opts);
  assert.equal(res.since, '2026-11-04');
  assert.match(res.note, /2026-11-04/);
});

test('parseSince: rifiuta date impossibili, future e testo a caso', () => {
  for (const args of [['31/11/2026'], ['2026-13-01'], ['10/12/2026'], ['ieri'], ['0'], ['-3'], ['32.1'], ['26-11-20']]) {
    assert.ok(parseSince(args, opts).error, args.join(' '));
  }
});

test('parseSince: a gennaio "20/12" è il dicembre appena passato', () => {
  const jan5 = Date.UTC(2027, 0, 5, 12) / 1000;
  assert.deepEqual(parseSince(['20/12'], { ...opts, now: jan5 }), { since: '2026-12-20' });
});

test('parseSince: i giorni si contano sul calendario anche al cambio dell’ora', () => {
  // 31 ottobre 2027, 23:30 CET (giorno di 25 ore)
  const now = Date.UTC(2027, 9, 31, 22, 30) / 1000;
  assert.deepEqual(parseSince(['2'], { ...opts, now }), { since: '2027-10-30' });
  // 29 marzo 2027, 00:30 CEST (dopo un giorno di 23 ore)
  const spring = Date.UTC(2027, 2, 28, 22, 30) / 1000;
  assert.deepEqual(parseSince(['2'], { ...opts, now: spring }), { since: '2027-03-28' });
});

test('parseSince: numeri enormi di giorni partono dall’inizio senza errori', () => {
  assert.deepEqual(parseSince(['1000000'], opts), { since: '2026-11-04' });
  assert.deepEqual(parseSince(['1000000000'], opts), { since: '2026-11-04' });
});
