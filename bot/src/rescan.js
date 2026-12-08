// Ricontrolla la chat del gruppo: chiede al telefono lo storico dei messaggi, a pagine,
// dal più recente al più vecchio. Le risposte arrivano come 'messaging-history.set'
// (tipo ON_DEMAND) e passano dal Collector come tutti gli altri messaggi: i risultati
// già salvati vengono ignorati da store.merge, quelli persi vengono aggiunti.

import { proto, toNumber } from 'baileys';
import { localDate } from './stats.js';

const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND;

const tsOf = (msg) => Number(toNumber(msg?.messageTimestamp ?? 0)) || 0;

export class Rescan {
  /**
   * @param {{ getGroupJid: () => string|null, timeZone: string, log: (...a: unknown[]) => void,
   *           onDone?: (summary: object) => unknown, pageSize?: number, timeoutMs?: number,
   *           setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} opts
   */
  constructor({
    getGroupJid,
    timeZone,
    log,
    onDone = () => {},
    pageSize = 50,
    timeoutMs = 60_000,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    Object.assign(this, { getGroupJid, timeZone, log, onDone, pageSize, timeoutMs, setTimer, clearTimer });
    /** messaggio più recente del gruppo visto dal bot: { key, ts } (punto di partenza) */
    this.newest = null;
    /** ricontrollo in corso, oppure null */
    this.active = null;
  }

  isGroupMessage(msg) {
    const jid = this.getGroupJid();
    return !!jid && msg?.key?.remoteJid === jid && !!msg.key.id && tsOf(msg) > 0;
  }

  /** Ricorda il messaggio più recente del gruppo. @returns {boolean} true se è cambiato */
  observe(msg) {
    if (!this.isGroupMessage(msg)) return false;
    const ts = tsOf(msg);
    if (this.newest && ts <= this.newest.ts) return false;
    const { remoteJid, id, fromMe, participant } = msg.key;
    this.newest = { key: { remoteJid, id, fromMe: !!fromMe, ...(participant ? { participant } : {}) }, ts };
    return true;
  }

  /**
   * Avvia il ricontrollo fino al giorno `since` (YYYY-MM-DD) compreso.
   * @returns {boolean} false se non può partire
   */
  start(sock, { since }) {
    if (this.active) {
      this.log('⏳ Sto già ricontrollando la chat.');
      return false;
    }
    if (!sock) {
      this.log('⚠️  Non sono collegato a WhatsApp: riprova tra poco.');
      return false;
    }
    if (!this.newest || this.newest.key.remoteJid !== this.getGroupJid()) {
      this.log('⚠️  Non ho ancora visto nessun messaggio del gruppo da cui partire.');
      this.log('   Aspetta che arrivi un messaggio nel gruppo (o scrivine uno) e riprova.');
      return false;
    }
    this.active = {
      sock,
      since,
      anchor: this.newest,
      pages: 0,
      messages: 0,
      timer: null,
      results: [],
      unrecognized: [],
    };
    this.log(`🔎 Ricontrollo la chat fino al ${since}: chiedo i messaggi al telefono…`);
    this.requestPage();
    return true;
  }

  /** Risultato letto da una pagina del ricontrollo: servirà per la verifica finale. */
  record(result) {
    if (this.active) this.active.results.push(result);
  }

  /** Messaggio del ricontrollo che sembra un risultato ma non è stato riconosciuto. */
  recordUnrecognized(message) {
    if (this.active) this.active.unrecognized.push(message);
  }

  requestPage() {
    const run = this.active;
    run.timer = this.setTimer(() => {
      if (this.active !== run) return;
      const secs = Math.round(this.timeoutMs / 1000);
      this.finish(run.pages ? 'il telefono non manda altri messaggi' : `nessuna risposta dal telefono entro ${secs} s`);
    }, this.timeoutMs);
    Promise.resolve()
      .then(() => run.sock.fetchMessageHistory(this.pageSize, run.anchor.key, run.anchor.ts * 1000))
      .catch((err) => {
        if (this.active === run) this.finish(`richiesta fallita: ${err?.message ?? err}`);
      });
  }

  /** Da chiamare con ogni evento 'messaging-history.set', dopo averne letto i messaggi. */
  onHistory({ messages, syncType }) {
    const run = this.active;
    if (!run || syncType !== ON_DEMAND) return;
    const timestamps = (messages ?? []).filter((m) => this.isGroupMessage(m)).map(tsOf);
    if (!timestamps.length) return; // risposta per un'altra chat
    const oldest = Math.min(...timestamps);
    if (oldest >= run.anchor.ts) return this.finish('inizio della chat raggiunto');

    this.clearTimer(run.timer);
    const oldestMsg = messages.find((m) => this.isGroupMessage(m) && tsOf(m) === oldest);
    run.anchor = { key: oldestMsg.key, ts: oldest };
    run.pages++;
    run.messages += timestamps.length;
    const oldestDate = localDate(oldest, this.timeZone);
    this.log(`   pagina ${run.pages}: ${timestamps.length} messaggi, fino al ${oldestDate}`);
    if (oldestDate < run.since) return this.finish(`raggiunto il ${run.since}`);
    this.requestPage();
  }

  finish(reason) {
    const run = this.active;
    if (!run) return;
    this.clearTimer(run.timer);
    this.active = null;
    const oldestDate = run.pages ? localDate(run.anchor.ts, this.timeZone) : null;
    this.log(
      `🔎 Ricontrollo finito (${reason}): ${run.messages} messaggi riletti` +
        (oldestDate ? `, dal ${oldestDate} a oggi.` : '.'),
    );
    if (oldestDate && oldestDate > run.since) {
      this.log(`   Il telefono non ha dato messaggi prima del ${oldestDate}.`);
      this.log('   Per i giorni precedenti usa un export della chat: npm run import -- _chat.txt');
    }
    const { since, pages, messages, results, unrecognized } = run;
    return this.onDone({ reason, since, pages, messages, oldestDate, results, unrecognized });
  }
}

const FILLER = new Set(['fino', 'al', 'a', 'dal', 'da', 'il']);
const pad = (n) => String(n).padStart(2, '0');

function isoDate(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  const ok = date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  return ok ? `${y}-${pad(m)}-${pad(d)}` : null;
}

/**
 * "2026-11-20", "20.11.2026", "20/11/26" → "2026-11-20"; "20/11" senza anno è l'ultimo
 * 20 novembre già passato (a gennaio "20/12" è il dicembre prima). Altrimenti null.
 */
function parseDate(text, today) {
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = text.match(/^(\d{1,2})[./](\d{1,2})(?:[./](\d{2}|\d{4}))?$/);
  if (!m) return null;
  const [day, month] = [Number(m[1]), Number(m[2])];
  if (m[3]) return isoDate(Number(m[3].length === 2 ? `20${m[3]}` : m[3]), month, day);
  const year = Number(today.slice(0, 4));
  const thisYear = isoDate(year, month, day);
  return thisYear && thisYear > today ? isoDate(year - 1, month, day) : thisYear;
}

/** Il giorno di calendario `days` giorni prima di `date` (YYYY-MM-DD), senza problemi di ora legale. */
function daysBefore(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d - days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * Argomenti del comando "ricontrolla": niente (dall'inizio), un numero di giorni,
 * oppure una data ("20/11", "fino al 20.11.2026", "2026-11-20").
 * @param {string[]} args
 * @param {{ now: number, timeZone: string, startDate: string }} opts now in secondi
 * @returns {{ since: string, note?: string } | { error: string }}
 */
export function parseSince(args, { now, timeZone, startDate }) {
  const words = args.filter((a) => a && !FILLER.has(a.toLowerCase()));
  if (!words.length) return { since: startDate };
  if (words.length > 1) return { error: `Non capisco "${words.join(' ')}": scrivi una data sola.` };
  const [arg] = words;
  const today = localDate(now, timeZone);
  let since;
  if (/^\d+$/.test(arg)) {
    const days = Number(arg);
    if (days < 1) return { error: 'Il numero di giorni deve essere almeno 1.' };
    // più giorni di quanti ne siano passati dall'inizio: si parte dall'inizio
    if (days > 36500) return { since: startDate };
    since = daysBefore(today, days - 1);
    return { since: since < startDate ? startDate : since };
  }
  since = parseDate(arg, today);
  if (!since) return { error: `"${arg}" non è una data valida (esempi: 20/11, 20.11.2026, 2026-11-20).` };
  if (since > today) return { error: `Il ${since} è nel futuro.` };
  if (since < startDate) {
    return { since: startDate, note: `Le statistiche partono dal ${startDate}: ricontrollo da lì.` };
  }
  return { since };
}
