import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReport, verifyResults } from '../src/verify.js';
import { buildAliasMap, emptyData } from '../src/stats.js';

const seen = (over = {}) => ({
  game: 'krillion',
  puzzle: 134,
  player: 'Max',
  score: 440,
  date: '2026-11-26',
  ts: 1000,
  msgId: 'M1',
  ...over,
});
const saved = (results) => ({ ...emptyData(), results });
const strip = ({ game, ...r }) => r;

test('un risultato salvato uguale è corretto', () => {
  const report = verifyResults([seen()], { krillion: saved([strip(seen())]) });
  assert.equal(report.ok.length, 1);
  assert.equal(report.missing.length + report.different.length + report.superseded.length, 0);
});

test('un risultato che non è sul sito è mancante', () => {
  const report = verifyResults([seen()], { krillion: saved([]) });
  assert.equal(report.missing.length, 1);
  assert.equal(report.ok.length, 0);
});

test('stesso messaggio con punteggio diverso: messaggio modificato, si mostra la differenza', () => {
  const report = verifyResults([seen()], { krillion: saved([strip(seen({ score: 435 }))]) });
  assert.equal(report.edited.length, 1);
  assert.match(report.edited[0].why, /440.*435/);
});

test('stesso messaggio salvato con un altro nome: si mostra il nome sul sito', () => {
  const report = verifyResults([seen()], { krillion: saved([strip(seen({ player: 'Massimo' }))]) });
  assert.equal(report.edited.length, 1);
  assert.match(report.edited[0].why, /Massimo/);
});

test('gli alias valgono anche nel confronto', () => {
  const aliasMap = buildAliasMap({ Maxi: 'Max' });
  const report = verifyResults([seen({ player: 'maxi' })], { krillion: saved([strip(seen())]) }, { aliasMap });
  assert.equal(report.ok.length, 1);
});

test('risultato salvato da un import (senza msgId) con lo stesso punteggio è corretto', () => {
  const { msgId, ...fromImport } = strip(seen());
  const report = verifyResults([seen()], { krillion: saved([fromImport]) });
  assert.equal(report.ok.length, 1);
});

test('un secondo messaggio dello stesso giocatore non conta: vale il primo', () => {
  const first = strip(seen({ msgId: 'M0', ts: 500, score: 300 }));
  const report = verifyResults([seen()], { krillion: saved([first]) });
  assert.equal(report.superseded.length, 1);
  assert.equal(report.different.length, 0);
});

test('punteggio diverso salvato da un messaggio successivo è un errore', () => {
  const later = strip(seen({ msgId: 'M9', ts: 2000, score: 300 }));
  const report = verifyResults([seen()], { krillion: saved([later]) });
  assert.equal(report.different.length, 1);
});

test('giochi diversi si confrontano col proprio file; lo stesso messaggio visto due volte conta una volta', () => {
  const s = seen({ game: 'songless', puzzle: 455, score: 95 });
  const report = verifyResults([seen(), seen(), s], {
    krillion: saved([strip(seen())]),
    songless: saved([]),
  });
  assert.equal(report.ok.length, 1);
  assert.equal(report.missing.length, 1);
  assert.equal(report.missing[0].seen.game, 'songless');
});

test('un gioco senza file caricato risulta mancante', () => {
  const report = verifyResults([seen()], {});
  assert.equal(report.missing.length, 1);
});

test('il riassunto elenca problemi e messaggi non riconosciuti', () => {
  const report = verifyResults([seen(), seen({ msgId: 'M2', player: 'Anna', score: 200 })], {
    krillion: saved([strip(seen({ msgId: 'M0', score: 435, ts: 5000 }))]),
  });
  const text = formatReport(report, {
    since: '2026-11-20',
    unrecognized: [{ player: 'Nic', date: '2026-11-25', text: 'Gioco nuovo 123' }],
  }).join('\n');
  assert.match(text, /2 risultati/);
  assert.match(text, /Anna/);
  assert.match(text, /Max/);
  assert.match(text, /Nic/);
});

test('il riassunto di una verifica tutta corretta lo dice chiaramente', () => {
  const report = verifyResults([seen()], { krillion: saved([strip(seen())]) });
  const text = formatReport(report, { since: '2026-11-20', unrecognized: [] }).join('\n');
  assert.match(text, /tutti/i);
});

test('stesso messaggio salvato dopo una modifica o con un altro nome: non è un errore', () => {
  const report = verifyResults(
    [seen({ score: 300 }), seen({ msgId: 'M2', puzzle: 135, player: '+41∙∙∙∙∙∙∙46' })],
    { krillion: saved([strip(seen({ score: 320 })), strip(seen({ msgId: 'M2', puzzle: 135, player: 'Nils' }))]) },
  );
  assert.equal(report.different.length, 0);
  assert.equal(report.edited.length, 2);
  const text = formatReport(report, { since: '2026-11-20' }).join('\n');
  assert.match(text, /Tutti/);
});

test('riga importata senza msgId nello stesso minuto con punteggio diverso: segnalata, non nascosta', () => {
  const { msgId, ...imported } = strip(seen({ score: 320, ts: 960 }));
  const report = verifyResults([seen({ ts: 1000, score: 300 })], { krillion: saved([imported]) });
  assert.equal(report.superseded.length, 0);
  assert.equal(report.different.length, 1);
});

test('i risultati in coda di salvataggio non sono segnalati come persi', () => {
  const report = verifyResults([seen()], { krillion: saved([]) });
  const text = formatReport(report, { since: '2026-11-20', isQueued: (r) => r.msgId === 'M1' }).join('\n');
  assert.match(text, /in attesa/);
  assert.doesNotMatch(text, /non sono sul sito/);
});

test('si verificano solo i risultati dalla data richiesta', () => {
  const report = verifyResults(
    [seen({ date: '2026-11-19', msgId: 'OLD' }), seen()],
    { krillion: saved([strip(seen())]) },
    { since: '2026-11-20' },
  );
  assert.equal(report.missing.length, 0);
  assert.equal(report.ok.length, 1);
});
