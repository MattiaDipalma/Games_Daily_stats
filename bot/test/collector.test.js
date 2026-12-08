import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Collector, messageText } from '../src/collector.js';
import { buildAliasMap } from '../src/stats.js';

const GROUP = '120363000000000000@g.us';
const RESULT = 'Krillion #80 🦐\n285\n🦐⚪🦐🔴🦐⬛⚪';

function setup({ config = {}, sock = {} } = {}) {
  const results = [];
  const collector = new Collector({
    config: { groupJid: GROUP, timeZone: 'Europe/Zurich', aliasMap: buildAliasMap({}), ...config },
    onResult: (r, info) => results.push({ ...r, ...info }),
  });
  return {
    collector,
    results,
    sock: { user: { id: '41790000000:5@s.whatsapp.net', name: 'Mattia' }, ...sock },
  };
}

const groupMsg = (text, key = {}, extra = {}) => ({
  key: { remoteJid: GROUP, id: 'MSG1', participant: '41791111111@s.whatsapp.net', fromMe: false, ...key },
  message: { conversation: text },
  messageTimestamp: 1791040000,
  pushName: 'Dani',
  ...extra,
});

test('legge un risultato dal gruppo', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(sock, groupMsg(RESULT));
  assert.equal(results.length, 1);
  assert.deepEqual(
    { ...results[0] },
    {
      game: 'krillion',
      puzzle: 80,
      score: 285,
      grid: '🦐⚪🦐🔴🦐⬛⚪',
      player: 'Dani',
      ts: 1791040000,
      date: '2026-10-03',
      msgId: 'MSG1',
      edit: false,
      rescan: false,
    },
  );
});

test('tre giochi nello stesso messaggio', async () => {
  const { collector, results, sock } = setup();
  const text = [
    RESULT,
    'Songless #432',
    '⬜⬜⬜⬜⬜ [Top Hits]',
    '⬜⬜🟩⬛⬛ [Hip Hop]',
    'Magnitudle — Size It Up',
    '2026-10-03',
    'Score: 246/500',
  ].join('\n');
  await collector.handleMessage(sock, groupMsg(text));
  assert.deepEqual(
    results.map((r) => [r.game, r.puzzle, r.score, r.player, r.msgId]),
    [
      ['krillion', 80, 285, 'Dani', 'MSG1'],
      ['songless', 432, 60, 'Dani', 'MSG1'],
      ['magnitudle', '2026-10-03', 246, 'Dani', 'MSG1'],
    ],
  );
});

test('Magnitudle senza data: vale il giorno del messaggio', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(sock, groupMsg('Magnitudle\n🟥🟥⬜⬜⬜ 40\n🟥⬜⬜⬜⬜ 15'));
  assert.deepEqual([results[0].puzzle, results[0].score], ['2026-10-03', 55]);
});

test('ignora altri gruppi, messaggi inoltrati e testo normale', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(sock, groupMsg(RESULT, { remoteJid: 'altro@g.us' }));
  await collector.handleMessage(sock, groupMsg('machsch du?'));
  await collector.handleMessage(sock, {
    ...groupMsg(''),
    message: { extendedTextMessage: { text: RESULT, contextInfo: { isForwarded: true } } },
  });
  await collector.handleMessage(sock, { key: { remoteJid: GROUP }, message: null });
  assert.equal(results.length, 0);
});

test('testo con anteprima link e messaggi effimeri', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(sock, {
    ...groupMsg(''),
    message: { ephemeralMessage: { message: { extendedTextMessage: { text: RESULT } } } },
  });
  assert.equal(results[0]?.score, 285);
  assert.equal(messageText({ imageMessage: { caption: 'ciao' } }).text, 'ciao');
});

test('nome: rubrica > nome profilo > numero mascherato; alias prima di tutto', async () => {
  const { collector, results, sock } = setup({
    config: { aliasMap: buildAliasMap({ '+41 79 333 33 33': 'Elia' }) },
  });
  collector.rememberContacts([
    { id: '41791111111@s.whatsapp.net', lid: '111@lid', name: 'Daniel' },
    { id: '222@lid', notify: 'nic_' },
  ]);

  await collector.handleMessage(sock, groupMsg(RESULT, { id: 'a' }));
  // LID come partecipante, numero in participantAlt
  await collector.handleMessage(
    sock,
    groupMsg(RESULT, { id: 'b', participant: '111@lid', participantAlt: undefined }),
  );
  await collector.handleMessage(
    sock,
    groupMsg(RESULT, { id: 'c', participant: '222@lid' }, { pushName: undefined }),
  );
  await collector.handleMessage(
    sock,
    groupMsg(
      RESULT,
      { id: 'd', participant: '444@lid', participantAlt: '41794444444@s.whatsapp.net' },
      { pushName: undefined },
    ),
  );
  await collector.handleMessage(
    sock,
    groupMsg(RESULT, { id: 'e', participant: '41793333333:12@s.whatsapp.net' }),
  );
  assert.deepEqual(
    results.map((r) => r.player),
    ['Daniel', 'Daniel', 'nic_', '+41∙∙∙∙∙∙∙44', 'Elia'],
  );
});

test('messaggi dello storico con il mittente fuori dalla chiave', async () => {
  const { collector, results, sock } = setup();
  collector.rememberContacts([{ id: '41796666666@s.whatsapp.net', name: 'Flu' }]);
  await collector.handleMessage(
    sock,
    groupMsg(
      RESULT,
      { participant: undefined },
      { participant: '41796666666@s.whatsapp.net', pushName: undefined },
    ),
  );
  assert.equal(results[0].player, 'Flu');
});

test('nome ricavato dalla mappatura LID → numero di Baileys', async () => {
  const { collector, results, sock } = setup({
    sock: {
      signalRepository: {
        lidMapping: {
          getPNForLID: async (lid) => (lid === '555@lid' ? '41795555555:3@s.whatsapp.net' : null),
        },
      },
    },
  });
  collector.rememberContacts([{ id: '41795555555@s.whatsapp.net', name: 'Jonas' }]);
  await collector.handleMessage(sock, groupMsg(RESULT, { participant: '555@lid' }, { pushName: 'jj' }));
  assert.equal(results[0].player, 'Jonas');
});

test('i miei messaggi usano MY_NAME o il nome del mio profilo', async () => {
  const a = setup();
  await a.collector.handleMessage(a.sock, groupMsg(RESULT, { fromMe: true, participant: undefined }));
  assert.equal(a.results[0].player, 'Mattia');

  const b = setup({ config: { myName: 'Mattia D.' } });
  await b.collector.handleMessage(b.sock, groupMsg(RESULT, { fromMe: true }));
  assert.equal(b.results[0].player, 'Mattia D.');
});

test('messaggio modificato (messages.update)', async () => {
  const { collector, results, sock } = setup();
  await collector.handleUpdate(sock, {
    key: { remoteJid: GROUP, id: 'MSG1', participant: '41791111111@s.whatsapp.net' },
    update: {
      message: { editedMessage: { message: { conversation: 'Krillion #80 🦐\n290\n🦐' } } },
      messageTimestamp: 1791040100,
    },
  });
  await collector.handleUpdate(sock, { key: { remoteJid: GROUP, id: 'X' }, update: { status: 3 } });
  assert.equal(results.length, 1);
  assert.equal(results[0].score, 290);
  assert.equal(results[0].msgId, 'MSG1');
  assert.equal(results[0].edit, true);
});

test('i messaggi arrivati prima di conoscere il gruppo vengono processati dopo', async () => {
  const { collector, results, sock } = setup({ config: { groupJid: null } });
  await collector.handleMessage(sock, groupMsg(RESULT));
  await collector.handleMessage(sock, groupMsg(RESULT, { remoteJid: 'altro@g.us', id: 'Z' }));
  assert.equal(results.length, 0);
  await collector.setGroup(sock, GROUP);
  assert.equal(results.length, 1);
  await collector.handleMessage(sock, groupMsg(RESULT, { id: 'later' }));
  assert.equal(results.length, 2);
});

test('gruppo non trovato: niente viene registrato', async () => {
  const { collector, results, sock } = setup({ config: { groupJid: null } });
  await collector.handleMessage(sock, groupMsg(RESULT));
  await collector.setGroup(sock, null);
  await collector.handleMessage(sock, groupMsg(RESULT, { id: 'later' }));
  assert.equal(results.length, 0);
  assert.equal(collector.held.length, 0);
});

test('timestamp Long di protobuf', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(
    sock,
    groupMsg(
      RESULT,
      {},
      { messageTimestamp: { low: 1791040000, high: 0, unsigned: true, toNumber: () => 1791040000 } },
    ),
  );
  assert.equal(results[0].ts, 1791040000);
});

test('segnala i messaggi che sembrano risultati ma non vengono riconosciuti', async () => {
  const unrecognized = [];
  const results = [];
  const collector = new Collector({
    config: { groupJid: GROUP, timeZone: 'Europe/Zurich', aliasMap: buildAliasMap({}) },
    onResult: (r) => results.push(r),
    onUnrecognized: (m) => unrecognized.push(m),
  });
  const sock = { user: { id: '41790000000:5@s.whatsapp.net', name: 'Mattia' } };
  const odd = 'Magnitudle — Size It Up\nNov 15\nRisultato: quasi perfetto\n430';

  await collector.handleMessage(sock, groupMsg(odd));
  await collector.handleMessage(sock, groupMsg('machsch du?', { id: 'MSG2' }));
  await collector.handleMessage(sock, groupMsg(RESULT, { id: 'MSG3' }));
  // negli altri gruppi non si guarda nemmeno
  await collector.handleMessage(sock, groupMsg(odd, { remoteJid: 'altro@g.us', id: 'MSG4' }));

  assert.deepEqual(unrecognized, [{ player: 'Dani', text: odd, ts: 1791040000, date: '2026-10-03', rescan: false }]);
  assert.equal(results.length, 1);
});

test('Noillirk dal gruppo: punti dai cerchi; la versione Krillion-style non conta e non viene segnalata', async () => {
  const unrecognized = [];
  const results = [];
  const collector = new Collector({
    config: { groupJid: GROUP, timeZone: 'Europe/Zurich', aliasMap: buildAliasMap({}) },
    onResult: (r) => results.push(r),
    onUnrecognized: (m) => unrecognized.push(m),
  });
  const sock = { user: { id: '41790000000:5@s.whatsapp.net', name: 'Mattia' } };
  const grid = '🟡🟠🟣🟠🟠⚫⚫🟠🟡🔵';
  await collector.handleMessage(
    sock,
    groupMsg(`Noillirk #37 · 5,375m\nInside the Storm\n${grid}\nCrowd Whisperer`, {}, { pushName: 'Nils' }),
  );
  await collector.handleMessage(
    sock,
    groupMsg(`Noillirk #37 · Krillion-style · 2,300m\nOver the Valley\n${grid}\nSide Trail`, { id: 'MSG2' }),
  );
  assert.deepEqual(
    results.map((r) => [r.game, r.puzzle, r.score, r.grid, r.player, r.date, r.msgId]),
    [['noillirk', 37, 1300, grid, 'Nils', '2026-10-03', 'MSG1']],
  );
  assert.deepEqual(unrecognized, []);
});

test('i messaggi del ricontrollo sono segnalati come tali', async () => {
  const { collector, results, sock } = setup();
  await collector.handleMessage(sock, groupMsg(RESULT), { rescan: true });
  assert.equal(results[0].rescan, true);
});
