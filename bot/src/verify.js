// Verifica: confronta i risultati letti dalla chat con quelli salvati sul sito
// (docs/data/<gioco>.json). Usata alla fine del comando "ricontrolla".
//
// Esiti per ogni risultato visto in chat:
//  - ok:          salvato uguale (stesso messaggio, oppure stesso giocatore/puzzle/punteggio)
//  - edited:      salvato dallo stesso messaggio ma con dati diversi: il messaggio è stato
//                 modificato, o nello storico il mittente ha un altro nome. Non è un errore.
//  - superseded:  il giocatore aveva già mandato un risultato prima: vale quello (regola del sito)
//  - different:   sul sito c'è un altro risultato per lo stesso giocatore e puzzle
//  - missing:     non c'è sul sito

import { puzzleLabel } from './parser.js';
import { resolveName } from './stats.js';

const keyOf = (r) => `${r.puzzle}\u0000${r.player.toLowerCase()}`;

function indexSaved(data, aliasMap) {
  const byMsgId = new Map();
  const byKey = new Map();
  for (const old of data?.results ?? []) {
    if (!old || typeof old.player !== 'string') continue;
    const r = { ...old, player: resolveName(old.player, aliasMap) };
    if (r.msgId) byMsgId.set(r.msgId, r);
    const prev = byKey.get(keyOf(r));
    if (!prev || (r.ts ?? Infinity) < (prev.ts ?? Infinity)) byKey.set(keyOf(r), r);
  }
  return { byMsgId, byKey };
}

function differences(r, s) {
  const out = [];
  if (s.puzzle !== r.puzzle) out.push(`puzzle ${r.puzzle} nel messaggio, ${s.puzzle} sul sito`);
  if (s.score !== r.score) out.push(`punteggio ${r.score} nel messaggio, ${s.score} sul sito`);
  if (s.player !== r.player) out.push(`nome "${r.player}" nel messaggio, "${s.player}" sul sito`);
  return out;
}

// un export della chat ha l'ora al minuto: una riga importata (senza msgId) entro un minuto
// dal messaggio è con ogni probabilità lo stesso messaggio
const IMPORT_PRECISION = 60;

function check(r, index) {
  const sameMsg = r.msgId ? index.byMsgId.get(r.msgId) : undefined;
  if (sameMsg) {
    const diff = differences(r, sameMsg);
    return diff.length ? { status: 'edited', saved: sameMsg, why: diff.join('; ') } : { status: 'ok' };
  }
  const sameKey = index.byKey.get(keyOf(r));
  if (!sameKey) return { status: 'missing' };
  if (sameKey.score === r.score) return { status: 'ok' };
  const scores = `punteggio ${r.score} nel messaggio, ${sameKey.score} sul sito`;
  const gap = (r.ts ?? 0) - (sameKey.ts ?? Infinity);
  if (!sameKey.msgId && gap >= 0 && gap < IMPORT_PRECISION) {
    return { status: 'different', saved: sameKey, why: `${scores} (riga importata da un export)` };
  }
  if (gap > 0) return { status: 'superseded', saved: sameKey };
  return { status: 'different', saved: sameKey, why: `${scores}, da un messaggio mandato dopo` };
}

/**
 * @param {object[]} seen risultati letti dalla chat (con "game")
 * @param {Record<string, { results: object[] }>} savedByGame dati del sito per gioco
 * @param {{ aliasMap?: Map<string, string>, since?: string }} [opts]
 *   since: si verificano solo i risultati da questo giorno (YYYY-MM-DD)
 */
export function verifyResults(seen, savedByGame, { aliasMap, since } = {}) {
  const indexes = new Map();
  const indexFor = (game) => {
    if (!indexes.has(game)) indexes.set(game, indexSaved(savedByGame[game], aliasMap));
    return indexes.get(game);
  };
  const report = { ok: [], edited: [], superseded: [], different: [], missing: [] };
  const done = new Set();
  for (const raw of seen) {
    if (since && raw.date && raw.date < since) continue;
    const id = `${raw.game}\u0000${raw.msgId ?? ''}\u0000${raw.puzzle}\u0000${raw.player}`;
    if (done.has(id)) continue;
    done.add(id);
    const r = { ...raw, player: resolveName(raw.player, aliasMap) };
    const { status, ...rest } = check(r, indexFor(r.game));
    report[status].push({ seen: r, ...rest });
  }
  return report;
}

const describe = ({ seen: r }) => `${puzzleLabel(r.game, r.puzzle)} – ${r.player}: ${r.score} (${r.date ?? '?'})`;

/**
 * Righe da mostrare nel terminale.
 * @param {{ since: string, unrecognized?: object[], isQueued?: (r: object) => boolean }} opts
 *   isQueued: true se il risultato è in coda per il salvataggio (non ancora sul sito)
 */
export function formatReport(report, { since, unrecognized = [], isQueued = () => false }) {
  const total = Object.values(report).reduce((n, list) => n + list.length, 0);
  const queued = report.missing.filter((e) => isQueued(e.seen));
  const missing = report.missing.filter((e) => !isQueued(e.seen));
  const lines = [`🔍 Verifica sul sito: ${total} risultati trovati in chat dal ${since}`];
  lines.push(`   ✅ ${report.ok.length} salvati correttamente`);
  if (report.edited.length) {
    lines.push(`   ✏️  ${report.edited.length} salvati dallo stesso messaggio, modificato o con un altro nome:`);
    for (const e of report.edited) lines.push(`      ${describe(e)} → ${e.why}`);
  }
  if (report.superseded.length) {
    lines.push(`   ℹ️  ${report.superseded.length} non contano perché il giocatore aveva già mandato un risultato:`);
    for (const e of report.superseded) lines.push(`      ${describe(e)} → sul sito vale ${e.saved.score}`);
  }
  if (report.different.length) {
    lines.push(`   ⚠️  ${report.different.length} salvati in modo diverso dal messaggio:`);
    for (const e of report.different) lines.push(`      ${describe(e)} → ${e.why}`);
  }
  if (queued.length) {
    lines.push(`   ⏳ ${queued.length} in attesa di salvataggio (il bot riprova da solo tra qualche minuto):`);
    for (const e of queued) lines.push(`      ${describe(e)}`);
  }
  if (missing.length) {
    lines.push(`   ❌ ${missing.length} non sono sul sito:`);
    for (const e of missing) lines.push(`      ${describe(e)}`);
  }
  if (unrecognized.length) {
    lines.push(`   ❓ ${unrecognized.length} messaggi sembrano risultati ma il bot non li riconosce:`);
    for (const m of unrecognized) {
      lines.push(`      ${m.date} – ${m.player}: ${m.text.replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 120)}`);
    }
  }
  if (!report.different.length && !report.missing.length && !unrecognized.length) {
    lines.push('   Tutti i risultati della chat sono sul sito. 👍');
  }
  return lines;
}
