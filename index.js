import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import axios from 'axios';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import NodeCache from '@cacheable/node-cache';

const AUTH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'session');
const MAX_HISTORY_MESSAGES = 8;
const MEMORY_TTL_MS = 15 * 60 * 1000;
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const AI_REQUEST_TIMEOUT_MS = 20_000;
const logger = pino({ level: 'silent' });
const chatMemory = new Map();
const messageStore = new NodeCache({
  stdTTL: 20 * 60,
  checkperiod: 60,
  useClones: false,
});
const msgRetryCounterCache = new NodeCache({ stdTTL: 60 * 60, useClones: false });
const sentMessageIds = new Set();
const MAX_SENT_MESSAGE_IDS = 500;
let activeSock = null;
let reconnectTimer = null;
let startPromise = null;
let isReconnecting = false;
let reconnectAttempts = 0;
let shuttingDown = false;
let manualLoginRequired = false;
let activeSaveCreds = null;
let activeListeners = null;

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
});

const apiKey = process.env.GROQ_API_KEY?.trim();
const model = process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-120b';

console.log('[ENV CHECK]', {
  GROQ_API_KEY: Boolean(apiKey),
  GROQ_MODEL: model,
});

if (!apiKey) {
  console.warn('[CONFIG] GROQ_API_KEY belum diisi. Tambahkan API key di file .env agar bot dapat membalas dengan AI.');
}

const systemPrompt = {
  role: 'system',
  content: 'Kamu adalah asisten AI untuk chat WhatsApp. Balas dalam Bahasa Indonesia dengan santai, ramah, cerdas, dan ringkas. Jawab langsung dan mudah dipahami.',
};

function getHistory(remoteJid) {
  const entry = chatMemory.get(remoteJid);
  if (!entry || Date.now() - entry.updatedAt > MEMORY_TTL_MS) {
    chatMemory.delete(remoteJid);
    return [];
  }
  return entry.messages;
}

function saveHistory(remoteJid, messages) {
  chatMemory.set(remoteJid, {
    messages: messages.slice(-MAX_HISTORY_MESSAGES),
    updatedAt: Date.now(),
  });
}

function extractText(messageContent) {
  let content = messageContent;
  while (content) {
    const wrapped = content.ephemeralMessage?.message
      ?? content.viewOnceMessage?.message
      ?? content.viewOnceMessageV2?.message
      ?? content.deviceSentMessage?.message
      ?? content.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }

  return content?.conversation
    ?? content?.extendedTextMessage?.text
    ?? content?.imageMessage?.caption
    ?? content?.videoMessage?.caption
    ?? '';
}

async function tanyaGroq(messages) {
  const response = await axios.post(
    GROQ_API_URL,
    {
      model,
      messages: [systemPrompt, ...messages],
      temperature: 0.7,
      max_tokens: 500,
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: AI_REQUEST_TIMEOUT_MS,
    },
  );
  return response.data?.choices?.[0]?.message?.content?.trim();
}

async function sendTrackedMessage(sock, remoteJid, content, options) {
  const sent = await sock.sendMessage(remoteJid, content, options);
  const messageId = sent?.key?.id;
  if (messageId) {
    if (sent.message) messageStore.set(messageId, sent.message);
    sentMessageIds.add(messageId);
    if (sentMessageIds.size > MAX_SENT_MESSAGE_IDS) {
      sentMessageIds.delete(sentMessageIds.values().next().value);
    }
  }
  return sent;
}

async function handleAiPrompt(sock, remoteJid, message, prompt) {
  let reply;
  try {
    if (!apiKey) throw new Error('GROQ_API_KEY belum diisi di file .env');

    const history = getHistory(remoteJid);
    const conversation = [...history, { role: 'user', content: prompt }];
    reply = await tanyaGroq(conversation);
    if (!reply) throw new Error('Groq API tidak mengembalikan balasan.');

    saveHistory(remoteJid, [
      ...conversation,
      { role: 'assistant', content: reply },
    ]);
  } catch (err) {
    console.error('[GROQ ERROR]', {
      name: err?.name,
      message: err?.message,
      code: err?.code,
      status: err?.response?.status,
      data: err?.response?.data,
      stack: err?.stack,
    });
    await sendTrackedMessage(
      sock,
      remoteJid,
      { text: 'Maaf, aku sedang mengalami kendala saat membalas. Coba lagi sebentar, ya.' },
      { quoted: message },
    );
    return;
  }

  await sendTrackedMessage(sock, remoteJid, { text: reply }, { quoted: message });
  console.log('[AI REPLY SENT]', { remoteJid });
}

function scheduleReconnect() {
  if (shuttingDown || manualLoginRequired || reconnectTimer || startPromise) return;
  reconnectAttempts += 1;
  const delay = Math.min(60_000, 2_000 * (2 ** Math.min(reconnectAttempts - 1, 5))) + Math.floor(Math.random() * 1000);
  isReconnecting = true;
  console.log(`[WHATSAPP] Reconnect ke-${reconnectAttempts} dalam ${Math.ceil(delay / 1000)} detik...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    isReconnecting = false;
    startBot().catch((err) => console.error('[WHATSAPP] Gagal reconnect:', err));
  }, delay);
}

async function startBot() {
  if (shuttingDown || manualLoginRequired || startPromise || isReconnecting) return startPromise;

  startPromise = (async () => {
    isReconnecting = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (activeSock) {
      const previousSock = activeSock;
      activeSock = null;
      if (activeListeners) {
        // Remove handlers only from the old socket; each new socket gets fresh listeners below.
        previousSock.ev.off('connection.update', activeListeners.onConnectionUpdate);
        previousSock.ev.off('messages.upsert', activeListeners.onMessagesUpsert);
        previousSock.ev.off('creds.update', activeListeners.onCredsUpdate);
        activeListeners = null;
      }
      try {
        previousSock.end?.();
      } catch (err) {
        console.warn('[WHATSAPP] Gagal menutup socket lama:', err.message);
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    activeSaveCreds = saveCreds;
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      version,
      logger,
      keepAliveIntervalMs: 25_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      getMessage: async (key) => messageStore.get(key.id) || undefined,
      msgRetryCounterCache,
      syncFullHistory: false,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast',
      markOnlineOnConnect: false,
    });
    activeSock = sock;

    // Attach immediately so every auth mutation is persisted by this socket.
    const onCredsUpdate = () => {
      saveCreds().catch((err) => console.error('[WHATSAPP] Gagal menyimpan kredensial:', err));
    };
    sock.ev.on('creds.update', onCredsUpdate);

    const onConnectionUpdate = ({ connection, lastDisconnect, qr }) => {
      if (qr) qrcode.generate(qr, { small: true });

      if (connection === 'open') {
        reconnectAttempts = 0;
        isReconnecting = false;
        console.log('Bot terhubung ke WhatsApp.');
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (sock !== activeSock) return;
        const errorMessage = lastDisconnect?.error?.message || 'Alasan tidak tersedia';
        console.log(`[WHATSAPP] Koneksi ditutup. statusCode=${statusCode ?? 'tidak tersedia'}; alasan=${errorMessage}`);
        if (shuttingDown) return;

        if (
          statusCode === DisconnectReason.loggedOut
          || statusCode === DisconnectReason.connectionReplaced
          || statusCode === DisconnectReason.badSession
        ) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = null;
          manualLoginRequired = true;
          isReconnecting = false;
          const reason = statusCode === DisconnectReason.connectionReplaced
            ? 'Koneksi digantikan (440); pastikan tidak ada instance bot lain yang aktif.'
            : 'Sesi logout/tidak valid; tautkan ulang sesi secara manual.';
          console.error(`[WHATSAPP] ${reason} Auto-reconnect dihentikan.`);
        } else {
          scheduleReconnect();
        }
      }
    };
    sock.ev.on('connection.update', onConnectionUpdate);

    const onMessagesUpsert = async ({ messages, type }) => {
      try {
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
          const remoteJid = msg.key?.remoteJid;
          const messageId = msg.key?.id;
          const text = msg.message ? String(extractText(msg.message) || '').trim() : '';

          if (!msg.message) continue;
          if (remoteJid === 'status@broadcast') continue;
          if (messageId && sentMessageIds.has(messageId)) continue;

          // Cache inbound content to support Baileys message retry requests.
          if (messageId) messageStore.set(messageId, msg.message);

          if (!text) continue;

          if (text.toLowerCase() === '.reset') {
            chatMemory.delete(remoteJid);
            console.log('[RESET TRIGGER]', { remoteJid, fromMe: Boolean(msg.key?.fromMe) });
            void sendTrackedMessage(
              sock,
              remoteJid,
              { text: 'Riwayat obrolan sudah dihapus. Mulai lagi, ya!' },
              { quoted: msg },
            )
              .then(() => console.log('[RESET REPLY SENT]', { remoteJid }))
              .catch((err) => console.error('[HANDLER ERROR]', err));
            continue;
          }

          const aiPrefix = /^\.ai(?:\s+|$)/i;
          if (!aiPrefix.test(text)) continue;

          console.log('[AI TRIGGER]', { remoteJid, fromMe: Boolean(msg.key?.fromMe) });
          const prompt = text.replace(aiPrefix, '').trim();
          if (!prompt) {
            void sendTrackedMessage(
              sock,
              remoteJid,
              { text: 'Gunakan format: .ai <pertanyaan>' },
              { quoted: msg },
            ).catch((err) => console.error('[HANDLER ERROR]', err));
            continue;
          }

          void (async () => {
            await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});
            try {
              await handleAiPrompt(sock, remoteJid, msg, prompt);
            } finally {
              await sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
            }
          })().catch((err) => console.error('[HANDLER ERROR]', err));
        }
      } catch (err) {
        console.error('[HANDLER ERROR]', err);
      }
    };
    sock.ev.on('messages.upsert', onMessagesUpsert);
    activeListeners = { onConnectionUpdate, onMessagesUpsert, onCredsUpdate };
  })().catch((err) => {
    isReconnecting = false;
    console.error('[WHATSAPP] Gagal menginisialisasi koneksi:', err);
    throw err;
  }).finally(() => {
    startPromise = null;
    if (!activeSock) scheduleReconnect();
  });

  return startPromise;
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[WHATSAPP] Menerima ${signal}; menutup koneksi dengan rapi...`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  await startPromise?.catch(() => {});
  const sock = activeSock;
  activeSock = null;
  if (sock) {
    if (activeListeners) {
      sock.ev.off('connection.update', activeListeners.onConnectionUpdate);
      sock.ev.off('messages.upsert', activeListeners.onMessagesUpsert);
      sock.ev.off('creds.update', activeListeners.onCredsUpdate);
      activeListeners = null;
    }
    // Save the latest credentials before closing the transport.
    await activeSaveCreds?.();
    await sock.end?.();
    sock.ev.removeAllListeners('creds.update');
  }
  activeSaveCreds = null;
  process.exit(0);
}

process.once('SIGINT', () => { gracefulShutdown('SIGINT').catch((err) => { console.error(err); process.exit(1); }); });
process.once('SIGTERM', () => { gracefulShutdown('SIGTERM').catch((err) => { console.error(err); process.exit(1); }); });

startBot().catch((err) => {
  console.error('Gagal menjalankan bot:', err);
  process.exitCode = 1;
});
