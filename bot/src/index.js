#!/usr/bin/env node
// Bot WhatsApp: legge i risultati di Krillion, Songless, Magnitudle e Noillirk dal gruppo
// e aggiorna docs/data/<gioco>.json.
//
// Si collega al tuo account come "dispositivo collegato" (come WhatsApp Web),
// legge soltanto: non invia messaggi e non segna nulla come letto.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadAndProcessHistorySyncNotification,
  fetchLatestBaileysVersion,
  getHistoryMsg,
  proto,
  useMultiFileAuthState,
} from 'baileys';
import { Collector } from './collector.js';
import { loadConfig } from './config.js';
import { GAMES, GAME_NAMES, puzzleLabel } from './parser.js';
import { Rescan, parseSince } from './rescan.js';
import { createStores } from './store.js';
import { formatReport, verifyResults } from './verify.js';

const config = loadConfig();
const stores = createStores(config);
const baileysLogger = pino({ level: process.env.LOG_LEVEL || 'error' });

const log = (...args) =>
  console.log(new Date().toLocaleString('it-CH', { timeZone: config.timeZone }), '|', ...args);

// ---------------------------------------------------------------------------
// Stato locale (non pubblicato): rubrica e risultati in attesa di essere salvati

const contactsFile = resolve(config.stateDir, 'contacts.json');
const pendingFile = resolve(config.stateDir, 'pending.json');
// messaggi che sembrano risultati ma che il bot non ha riconosciuto (un messaggio per riga)
const unrecognizedFile = resolve(config.stateDir, 'non-riconosciuti.log');
// ultimo messaggio del gruppo: da qui parte il comando "ricontrolla"
const lastMessageFile = resolve(config.stateDir, 'last-message.json');

/** chiave → risultato da salvare (con il campo "game") */
const pending = new Map();
const pendingKey = (r) => `${r.game}\u0000${r.msgId ?? `${r.player}#${r.puzzle}`}`;

const collector = new Collector({
  config,
  onResult: async (result, { edit, rescan: fromRescan }) => {
    if (result.date < config.startDate) return; // prima dell'inizio delle statistiche
    if (fromRescan) {
      rescan.record(result); // per la verifica finale
      // dal ricontrollo: si salva solo se manca (vedi mergeResults onlyNew), e non
      // sostituisce un risultato arrivato dal vivo ancora in attesa
      const key = pendingKey(result);
      if (!pending.has(key)) pending.set(key, { ...result, rescan: true });
      if (!rescan.active) {
        // pagina arrivata dopo la fine del ricontrollo: si salva come un risultato normale
        await savePending().catch(() => {});
        scheduleFlush();
      }
      return;
    }
    pending.set(pendingKey(result), result);
    log(
      `📥 ${edit ? '(modificato) ' : ''}${puzzleLabel(result.game, result.puzzle)} – ${result.player}: ${result.score}`,
    );
    await savePending().catch(() => {});
    scheduleFlush();
  },
  // Un gioco ha cambiato il testo da condividere? Il messaggio finisce nel log e in
  // state/non-riconosciuti.log, così si vede subito cosa è arrivato.
  onUnrecognized: async ({ player, text, ts, date, rescan: fromRescan }) => {
    if (date < config.startDate) return;
    // dal ricontrollo: già nel log quando era arrivato, si mostra solo nella verifica finale
    if (fromRescan) return rescan.recordUnrecognized({ player, date, text });
    const oneLine = text.replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 400);
    log(`❓ Sembra un risultato ma non lo riconosco – ${player}: ${oneLine}`);
    const row = { at: new Date(ts * 1000).toISOString(), player, text: text.slice(0, 2000) };
    await appendFile(unrecognizedFile, JSON.stringify(row) + '\n').catch(() => {});
  },
});

const rescan = new Rescan({
  getGroupJid: () => collector.groupJid,
  timeZone: config.timeZone,
  log,
  onDone: async ({ since, messages, results, unrecognized }) => {
    await savePending().catch(() => {});
    if (pending.size === 0) {
      log('💾 Nessun risultato da salvare.');
    } else {
      clearTimeout(flushTimer);
      await flush().catch(() => {});
    }
    if (!messages) return log('🔍 Nessun messaggio riletto: non c’è niente da confrontare con il sito.');
    await verifyOnSite(results, { since, unrecognized });
  },
});

/** Rilegge i file del sito e li confronta con i risultati trovati dal ricontrollo. */
async function verifyOnSite(results, { since, unrecognized }) {
  const savedByGame = {};
  for (const game of GAMES) {
    try {
      savedByGame[game] = await stores[game].load();
    } catch (err) {
      log(`⚠️  Impossibile leggere ${GAME_NAMES[game]} da ${stores[game].name}: ${err.message}`);
      log('   Verifica annullata: riprova più tardi.');
      return;
    }
  }
  const report = verifyResults(results, savedByGame, { aliasMap: config.aliasMap, since });
  // salvataggio fallito: i risultati restano in coda e il bot riprova da solo
  const queued = new Set([...pending.values()].map((r) => `${r.game}\u0000${r.msgId}`));
  const isQueued = (r) => queued.has(`${r.game}\u0000${r.msgId}`);
  const recent = unrecognized.filter((m) => m.date >= since);
  for (const line of formatReport(report, { since, unrecognized: recent, isQueued })) log(line);
}

let lastMessageSaveTimer = null;
function observeGroupMessage(msg) {
  if (!rescan.observe(msg)) return;
  clearTimeout(lastMessageSaveTimer);
  lastMessageSaveTimer = setTimeout(() => {
    writeFile(lastMessageFile, JSON.stringify(rescan.newest, null, 2)).catch(() => {});
  }, 2000);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function savePending() {
  await writeFile(pendingFile, JSON.stringify([...pending.values()], null, 2));
}

let contactsSaveTimer = null;
function rememberContacts(list) {
  if (!collector.rememberContacts(list)) return;
  clearTimeout(contactsSaveTimer);
  contactsSaveTimer = setTimeout(() => {
    writeFile(contactsFile, JSON.stringify(Object.fromEntries(collector.contacts), null, 2)).catch((err) =>
      log('⚠️  Impossibile salvare la rubrica:', err.message),
    );
  }, 2000);
}

// ---------------------------------------------------------------------------
// Gruppo

async function resolveGroup(sock) {
  if (config.groupJid) return;
  let groups;
  try {
    groups = Object.values(await sock.groupFetchAllParticipating());
  } catch (err) {
    log('⚠️  Impossibile leggere la lista dei gruppi:', err.message);
    return;
  }
  const wanted = config.groupName.toLowerCase();
  const match = groups.find((g) => g.subject?.trim().toLowerCase() === wanted);
  if (match) {
    log(`👥 Gruppo trovato: "${match.subject}" (${match.id})`);
  } else {
    log(`⚠️  Nessun gruppo chiamato "${config.groupName}". Gruppi disponibili:`);
    for (const g of groups) log(`     - ${g.subject}  (${g.id})`);
    log('   Imposta GROUP_NAME (o GROUP_JID) nel file .env e riavvia il bot.');
  }
  await collector.setGroup(sock, match?.id ?? null);
}

// ---------------------------------------------------------------------------
// Salvataggio (a gruppi, per non fare un commit per ogni messaggio):
// un commit per ogni gioco che ha risultati nuovi.

let flushTimer = null;
let flushing = null;

function scheduleFlush(delay = config.flushDelayMs) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch(() => {});
  }, delay);
}

async function flushGame(game, batch) {
  const live = batch.filter(([, r]) => !r.rescan).map(([, r]) => r);
  const rescanned = batch.filter(([, r]) => r.rescan).map(([, r]) => r);
  let changed = false;
  const added = [];
  const updated = [];
  for (const [list, onlyNew] of [[live, false], [rescanned, true]]) {
    if (!list.length) continue;
    const res = await stores[game].merge(list, { aliasMap: config.aliasMap, onlyNew });
    changed ||= res.changed;
    added.push(...res.added);
    updated.push(...res.updated);
  }
  for (const [key, r] of batch) if (pending.get(key) === r) pending.delete(key);
  log(
    changed
      ? `💾 ${GAME_NAMES[game]} salvato su ${stores[game].name}: ${added.length} nuovi, ${updated.length} aggiornati`
      : `💾 ${GAME_NAMES[game]}: nessuna novità da salvare`,
  );
}

async function flush() {
  while (flushing) await flushing;
  if (pending.size === 0) return;
  flushing = (async () => {
    let failed = false;
    for (const game of GAMES) {
      const batch = [...pending].filter(([, r]) => r.game === game);
      if (!batch.length) continue;
      try {
        await flushGame(game, batch);
      } catch (err) {
        failed = true;
        log(`❌ Salvataggio di ${GAME_NAMES[game]} fallito (riprovo tra 5 minuti): ${err.message}`);
      }
    }
    await savePending().catch(() => {});
    if (failed) scheduleFlush(5 * 60 * 1000);
  })();
  try {
    await flushing;
  } finally {
    flushing = null;
  }
}

// ---------------------------------------------------------------------------
// Connessione a WhatsApp

let retries = 0;
/** connessione attiva (null mentre è scollegato) */
let currentSock = null;

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(10000) }));
  } catch {
    // si usa la versione inclusa in Baileys
  }

  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: baileysLogger,
    // "Desktop" + syncFullHistory: al primo collegamento WhatsApp invia anche
    // lo storico dei messaggi, così vengono recuperati i risultati passati.
    // Windows e non macOS: da fine giugno 2026 WhatsApp chiude con 428 i client
    // "Mac OS Desktop" prima del QR (vedi patches/ per la correzione a Baileys).
    browser: Browsers.windows('Desktop'),
    syncFullHistory: true,
    shouldSyncHistoryMessage: () => true,
    // non risultare "online": le notifiche continuano ad arrivare sul telefono
    markOnlineOnConnect: false,
  });

  let pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (config.pairingPhone && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(config.pairingPhone);
          log(`🔑 Codice di collegamento: ${code}`);
          log(
            '   WhatsApp → Dispositivi collegati → Collega un dispositivo → Collega con numero di telefono',
          );
        } catch (err) {
          log('⚠️  Codice di collegamento non disponibile:', err.message);
        }
      } else if (!config.pairingPhone) {
        log('📱 Scansiona il QR: WhatsApp → Impostazioni → Dispositivi collegati → Collega un dispositivo');
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === 'open') {
      retries = 0;
      currentSock = sock;
      log(`✅ Collegato a WhatsApp come ${sock.user?.name ?? sock.user?.id}`);
      await resolveGroup(sock);
    }

    if (connection === 'close') {
      if (currentSock === sock) currentSock = null;
      rescan.finish('connessione chiusa');
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('🚪 Il dispositivo è stato scollegato da WhatsApp.');
        log(`   Cancella la cartella "${config.authDir}" e riavvia il bot per collegarlo di nuovo.`);
        await flush().catch(() => {});
        process.exit(1);
      }
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(60, 2 ** retries) * 1000;
      retries++;
      log(`🔌 Connessione chiusa (${code ?? 'sconosciuto'}), riconnessione tra ${delay / 1000}s…`);
      setTimeout(() => connect().catch(fatal), delay);
    }
  });

  sock.ev.on('contacts.upsert', rememberContacts);
  sock.ev.on('contacts.update', rememberContacts);

  sock.ev.on('messaging-history.set', async ({ messages, contacts, syncType }) => {
    rememberContacts(contacts);
    // le risposte al ricontrollo si leggono da messages.upsert (vedi readOnDemandHistory)
    if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) return;
    for (const msg of messages ?? []) {
      await collector.handleMessage(sock, msg);
      observeGroupMessage(msg);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages ?? []) {
      if (await readOnDemandHistory(sock, msg)) continue;
      await collector.handleMessage(sock, msg);
      observeGroupMessage(msg);
    }
  });

  sock.ev.on('messages.update', async (updates) => {
    for (const u of updates ?? []) await collector.handleUpdate(sock, u);
  });
}

// ---------------------------------------------------------------------------
// Comandi da scrivere nel terminale mentre il bot è acceso

function printHelp() {
  log('⌨️  Comandi:');
  log('   ricontrolla        rilegge tutta la chat (dal ' + config.startDate + ') e salva i risultati persi');
  log('   ricontrolla 7      rilegge solo gli ultimi 7 giorni');
  log('   ricontrolla 20/11  rilegge fino al 20 novembre (anche 20.11.2026 o 2026-11-20)');
  log('   Alla fine salva i risultati mancanti e controlla che tutti siano sul sito.');
  log('   aiuto              mostra questo elenco');
}

function handleCommand(line) {
  const [cmd, ...args] = line.trim().toLowerCase().split(/\s+/);
  if (!cmd) return;
  if (cmd === 'ricontrolla' || cmd === 'rescan') {
    const parsed = parseSince(args, {
      now: Math.floor(Date.now() / 1000),
      timeZone: config.timeZone,
      startDate: config.startDate,
    });
    if (parsed.error) return log(`⚠️  ${parsed.error} Uso: ricontrolla [giorni | data], es. "ricontrolla 20/11"`);
    if (parsed.note) log(`ℹ️  ${parsed.note}`);
    rescan.start(currentSock, { since: parsed.since });
    return;
  }
  if (cmd === 'aiuto' || cmd === 'help' || cmd === '?') return printHelp();
  log(`❔ Comando sconosciuto: "${cmd}". Scrivi "aiuto" per l'elenco.`);
}

function listenForCommands() {
  if (!process.stdin.isTTY) return; // avviato senza terminale: niente comandi
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    try {
      handleCommand(line);
    } catch (err) {
      log('⚠️  Comando non riuscito:', err?.message ?? err);
    }
  });
  rl.on('close', () => shutdown('Ctrl+D'));
}

/**
 * Risposta del telefono al ricontrollo. Si scarica qui e non da 'messaging-history.set'
 * perché Baileys lì toglie i messaggi già visti in questa connessione: un secondo
 * "ricontrolla" riceverebbe pagine vuote.
 * @returns {Promise<boolean>} true se il messaggio era una risposta al ricontrollo
 */
async function readOnDemandHistory(sock, msg) {
  if (!msg?.key?.fromMe) return false;
  const notification = getHistoryMsg(msg.message);
  if (notification?.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) return false;
  try {
    const data = await downloadAndProcessHistorySyncNotification(notification, {});
    for (const m of data.messages ?? []) await collector.handleMessage(sock, m, { rescan: true });
    rescan.onHistory(data);
  } catch (err) {
    log('⚠️  Impossibile leggere la risposta del telefono:', err.message);
  }
  return true;
}

function fatal(err) {
  log('❌ Errore:', err?.stack ?? err);
  process.exit(1);
}

async function shutdown(signal) {
  log(`${signal}: salvo i risultati in sospeso ed esco…`);
  clearTimeout(flushTimer);
  await flush().catch(() => {});
  process.exit(0);
}

async function main() {
  await mkdir(config.stateDir, { recursive: true });
  collector.rememberContacts(
    Object.entries(await readJson(contactsFile, {})).map(([id, c]) => ({ id, ...c })),
  );
  const lastMessage = await readJson(lastMessageFile, null);
  if (lastMessage?.key?.id) rescan.newest = lastMessage;
  for (const r of await readJson(pendingFile, [])) if (GAMES.includes(r.game)) pending.set(pendingKey(r), r);

  log(`🎮 Games Daily stats bot – gruppo "${config.groupJid ?? config.groupName}"`);
  if (!config.githubToken) log('   (GITHUB_TOKEN non impostato: scrivo solo i file locali)');
  if (Object.keys(config.aliases).length) log(`   Alias caricati: ${Object.keys(config.aliases).length}`);

  for (const game of GAMES) {
    try {
      const data = await stores[game].load();
      log(
        `   ${GAME_NAMES[game].padEnd(10)} ${String(data.results.length).padStart(5)} risultati – ${stores[game].name}`,
      );
    } catch (err) {
      log(
        `⚠️  Non riesco a leggere ${GAME_NAMES[game]} (${err.message}). Controlla GITHUB_TOKEN/GITHUB_REPO.`,
      );
    }
  }

  if (pending.size) scheduleFlush(5000);

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  log('   Connessione a WhatsApp…');
  await connect();
  listenForCommands();
  log('   Scrivi "ricontrolla" per rileggere la chat e recuperare i risultati persi ("aiuto" per i comandi).');
}

main().catch(fatal);
