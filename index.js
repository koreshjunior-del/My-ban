'use strict';

const NODE_MAJOR = parseInt(process.versions.node.split('.')[0], 10);
if (NODE_MAJOR < 20) {
  console.error(
    `\nNode ${process.version} is too old for this bot.\n` +
      `Upgrade to Node 20 or newer (https://nodejs.org), then run: npm install && npm start\n`
  );
  process.exit(1);
}

/**
 * WhatsApp multi-device bot
 * Commands: /bug, /bugall, /buglong, /buguser, /stop, /ban, /unban, /banlist, /banall, /help
 */

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  delay,
  Browsers,
} = require('@whiskeysockets/baileys');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth');
const BAN_FILE = path.resolve(process.env.BAN_FILE || './bans.json');
const PAIR_NUMBER = (process.env.PAIR_NUMBER || '').replace(/\D/g, '');
const OWNER_NUMBERS = (process.env.OWNER_NUMBERS || '')
  .split(',')
  .map((s) => s.replace(/\D/g, ''))
  .filter(Boolean);
const PREFIXES = (process.env.PREFIX || '!,/,.').split(',').map((s) => s.trim()).filter(Boolean);
const TG_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT = process.env.TG_CHAT_ID || '';
const DEFAULT_COUNT = parseInt(process.env.DEFAULT_COUNT || '200', 10);
const DEFAULT_DELAY = parseInt(process.env.DEFAULT_DELAY || '25', 10);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const activeFloods = new Map(); // jid -> { stopped }
const sentIds = new Map(); // message id -> timestamp
let sock = null;
let startedAt = Date.now();
let reconnectAttempts = 0;

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

async function notifyTG(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text }),
    });
  } catch (e) {
    /* ignore */
  }
}

function rememberSent(id) {
  if (!id) return;
  sentIds.set(id, Date.now());
  if (sentIds.size > 2000) {
    const cutoff = Date.now() - 120000;
    for (const [k, t] of sentIds) {
      if (t < cutoff) sentIds.delete(k);
    }
  }
}

// ---------------------------------------------------------------------------
// Ban list persistence
// ---------------------------------------------------------------------------
function loadBans() {
  try {
    const data = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
    if (!data || typeof data !== 'object') return { numbers: {}, channels: {} };
    if (!data.numbers) data.numbers = {};
    if (!data.channels) data.channels = {};
    return data;
  } catch {
    return { numbers: {}, channels: {} };
  }
}

function saveBans(bans) {
  try {
    fs.writeFileSync(BAN_FILE, JSON.stringify(bans, null, 2));
  } catch (e) {
    log('saveBans failed:', e.message);
  }
}

const bans = loadBans();
if (!bans.numbers) bans.numbers = {};
if (!bans.channels) bans.channels = {};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function digitsOf(jid) {
  return String(jid || '').split('@')[0].split(':')[0];
}

function toUserJid(number) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
}

function normalizeJid(jid) {
  if (!jid) return '';
  try {
    return jidNormalizedUser(jid);
  } catch {
    return jid;
  }
}

// ---------------------------------------------------------------------------
// Channel (WhatsApp newsletter) helpers
// ---------------------------------------------------------------------------
// A channel is identified by its <id>@newsletter JID for the API, but its
// invite code (the part after https://whatsapp.com/channel/) is far easier
// for a human to copy.  We store the full JID as the key and keep the invite
// code alongside it for display.
function isChannelJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@newsletter');
}

function channelJidFromInvite(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (/^\d+@newsletter$/i.test(s)) return s.replace(/@newsletter$/i, '@newsletter');
  const mLink = s.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  const code = mLink ? mLink[1] : s.replace(/^.*\//, '').replace(/[?#].*$/, '');
  if (!code || !/^[A-Za-z0-9_-]+$/.test(code)) return null;
  return `${code}@newsletter`;
}

function getContextInfo(message) {
  if (!message || typeof message !== 'object') return {};
  let sys = message;
  if (message.ephemeralMessage) sys = message.ephemeralMessage.message;
  else if (message.viewOnceMessage) sys = message.viewOnceMessage.message;
  else if (message.viewOnceMessageV2) sys = message.viewOnceMessageV2.message;
  if (!sys || typeof sys !== 'object') return {};
  for (const v of Object.values(sys)) {
    if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo;
  }
  return {};
}

function channelCode(jid) {
  return String(jid || '').replace(/@newsletter$/, '');
}

// Turn "what the admin typed" (invite link / invite code / numeric JID) into
// the numeric <id>@newsletter JID that forwarded messages carry.  Invite
// links only carry the short code, so we ask WhatsApp for the real id; if the
// lookup fails we still keep the code form so the ban isn't lost.
async function resolveChannelJid(input) {
  const parsed = channelJidFromInvite(input);
  if (!parsed) return null;
  const code = channelCode(parsed);
  if (/^\d+$/.test(code)) return { jid: parsed, name: '' };
  try {
    const meta = await sock.newsletterMetadata('invite', code);
    const id = meta?.id ? String(meta.id) : '';
    if (id) {
      const jid = id.endsWith('@newsletter') ? id : `${id}@newsletter`;
      return { jid, name: meta?.name || '', code };
    }
  } catch (e) {
    log('newsletterMetadata(invite) failed:', e.message);
  }
  return { jid: parsed, name: '' };
}

// A WhatsApp number counts as banned if its digits are in bans.numbers.
function findBannedNumber(jid) {
  const d = digitsOf(jid);
  if (!d) return null;
  return bans.numbers[d] || null;
}

// A channel counts as banned if its JID is stored, or if any stored entry
// matches its invite code (covers bans saved before the id could be resolved).
function findBannedChannel(jid) {
  if (!jid) return null;
  if (bans.channels[jid]) return bans.channels[jid];
  const code = channelCode(jid);
  for (const [key, info] of Object.entries(bans.channels)) {
    if (info?.code === code || channelCode(key) === code) return info;
  }
  return null;
}

// Pull the channel that a message was forwarded from.  WhatsApp puts this in
// the message's contextInfo when someone forwards a channel post into a group.
function getForwardedChannelInfo(message) {
  if (!message || typeof message !== 'object') return null;
  // Walk every message wrapper looking for a contextInfo that carries the
  // forwarded-newsletter marker.  Covers text, media, polls, buttons, etc.
  let sys = message;
  if (message.ephemeralMessage) sys = message.ephemeralMessage.message;
  else if (message.viewOnceMessage) sys = message.viewOnceMessage.message;
  else if (message.viewOnceMessageV2) sys = message.viewOnceMessageV2.message;
  else if (message.documentWithCaptionMessage) sys = message.documentWithCaptionMessage.message;
  if (!sys || typeof sys !== 'object') return null;

  let info = null;
  for (const v of Object.values(sys)) {
    if (v && typeof v === 'object' && v.contextInfo?.forwardedNewsletterMessageInfo) {
      info = v.contextInfo.forwardedNewsletterMessageInfo;
      break;
    }
  }
  if (!info?.newsletterJid) return null;
  const jid = info.newsletterJid.endsWith('@newsletter')
    ? info.newsletterJid
    : `${info.newsletterJid}@newsletter`;
  return {
    jid,
    name: info.newsletterName || '',
    serverMessageId: info.serverMessageId ?? null,
  };
}

// Any channel JID mentioned in the message text (e.g. a channel link or a
// raw 120363000000000000@newsletter id) counts as a channel to ban.
function getChannelRefsFromText(text) {
  const out = [];
  if (!text) return out;
  const linkRe = /whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/gi;
  let m;
  while ((m = linkRe.exec(text)) !== null) out.push(`${m[1]}@newsletter`);
  const jidRe = /(\d+)@newsletter/g;
  while ((m = jidRe.exec(text)) !== null) out.push(`${m[1]}@newsletter`);
  return out;
}

function getText(message) {
  if (!message) return '';
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedButtonId ||
    message.listResponseMessage?.singleSelectReply?.selectedRowId ||
    message.templateButtonReplyMessage?.selectedId ||
    ''
  );
}

function getMentions(message) {
  const ctx = message?.extendedTextMessage?.contextInfo || message?.imageMessage?.contextInfo || {};
  const list = Array.isArray(ctx.mentionedJid) ? [...ctx.mentionedJid] : [];
  if (ctx.participant && !list.includes(ctx.participant)) list.push(ctx.participant);
  return list;
}

function isOwner(jid) {
  if (OWNER_NUMBERS.length === 0) return true;
  return OWNER_NUMBERS.includes(digitsOf(jid));
}

// Strictly "this number is in OWNER_NUMBERS" — used to keep the real owner's
// own messages from being deleted by the ban enforcers.  When OWNER_NUMBERS is
// empty everybody can command the bot, but nobody is exempt from bans.
function isListedOwner(jid) {
  return OWNER_NUMBERS.length > 0 && OWNER_NUMBERS.includes(digitsOf(jid));
}

function ownerAllowedForCall(msg, senderJid) {
  if (msg.key.fromMe) return true;
  return isOwner(senderJid);
}

function parsePrefix(text) {
  for (const p of PREFIXES) {
    if (text.startsWith(p)) return { prefix: p, rest: text.slice(p.length).trim() };
  }
  return null;
}

async function isBotGroupAdmin(groupJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const me = jidNormalizedUser(sock.user?.id || '');
    const p = meta.participants.find((x) => jidNormalizedUser(x.id) === me);
    return p && (p.admin === 'admin' || p.admin === 'superadmin');
  } catch {
    return false;
  }
}

async function reply(jid, msg, text) {
  try {
    const sent = await sock.sendMessage(jid, { text }, { quoted: msg });
    rememberSent(sent?.key?.id);
  } catch (e) {
    log('reply failed:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Flood engine
// ---------------------------------------------------------------------------
async function flood(targetJid, { count, delayMs, text, mentions }) {
  const state = { stopped: false };
  activeFloods.set(targetJid, state);
  let sent = 0;
  try {
    for (let i = 0; i < count; i++) {
      if (state.stopped) break;
      const payload = { text };
      if (mentions && mentions.length) payload.mentions = mentions;
      const res = await sock.sendMessage(targetJid, payload);
      rememberSent(res?.key?.id);
      sent++;
      if (delayMs > 0) await delay(delayMs);
    }
  } catch (e) {
    log('flood error:', e.message);
  } finally {
    if (activeFloods.get(targetJid) === state) activeFloods.delete(targetJid);
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
const HELP_TEXT = [
  'WhatsApp bot commands',
  '',
  '/bug [count] [delayMs] [text] — burst messages in this chat',
  '/bugall [count] [delayMs] [text] — burst + mention everyone (group)',
  '/buglong [chars] [text] — one giant message (default 60000 chars)',
  '/buguser <number> [count] [delayMs] [text] — burst a DM at a number',
  '/stop — stop the burst in this chat',
  '/ban @user — kick + add to ban list (bot must be admin)',
  '/ban (reply) — same, for the quoted sender',
  '/ban <number> — ban that number (auto-delete + auto-kick)',
  '/bannumber <number> — ban a number from anywhere, kicks if present',
  '/unban <number>',
  '/banlist',
  '/banall — remove every non-admin member (owner only)',
  '/banchannel <channel link or id> — delete messages forwarded from this channel',
  '/unbanchannel <channel link or id>',
  '/channellist — show banned channels',
  '/status',
].join('\n');

async function handleCommand(msg, chatJid, senderJid, cmd, args, text) {
  const name = cmd.toLowerCase();
  const isGroup = chatJid.endsWith('@g.us');

  switch (name) {
    case 'help':
    case 'h': {
      await reply(chatJid, msg, HELP_TEXT);
      return;
    }

    case 'status': {
      const active = activeFloods.has(chatJid);
      await reply(
        chatJid,
        msg,
        `Bot online\nUptime: ${Math.floor((Date.now() - startedAt) / 1000)}s\nActive burst here: ${active ? 'yes' : 'no'}\nBanned numbers: ${Object.keys(bans.numbers).length}\nBanned channels: ${Object.keys(bans.channels).length}`
      );
      return;
    }

    case 'stop': {
      const state = activeFloods.get(chatJid);
      if (state) {
        state.stopped = true;
        activeFloods.delete(chatJid);
        await reply(chatJid, msg, 'Stopped.');
      } else {
        await reply(chatJid, msg, 'Nothing running here.');
      }
      return;
    }

    case 'bug':
    case 'bomb':
    case 'burst': {
      let count = DEFAULT_COUNT;
      let delayMs = DEFAULT_DELAY;
      let rest = [...args];

      if (rest.length && /^\d+$/.test(rest[0])) {
        count = Math.min(Math.max(parseInt(rest.shift(), 10), 1), 5000);
      }
      if (rest.length && /^\d+$/.test(rest[0])) {
        delayMs = Math.min(Math.max(parseInt(rest.shift(), 10), 0), 60000);
      }
      const body = rest.join(' ').trim() || '\u{1F480}';
      if (activeFloods.has(chatJid)) {
        await reply(chatJid, msg, 'Already running. /stop first.');
        return;
      }
      await reply(chatJid, msg, `Burst: ${count} msgs, ${delayMs}ms gap.`);
      await flood(chatJid, { count, delayMs, text: body, mentions: getMentions(msg.message) });
      return;
    }

    case 'bugall': {
      if (!isGroup) {
        await reply(chatJid, msg, 'Groups only — use /bug here.');
        return;
      }
      let count = DEFAULT_COUNT;
      let delayMs = DEFAULT_DELAY;
      let rest = [...args];
      if (rest.length && /^\d+$/.test(rest[0])) count = Math.min(Math.max(parseInt(rest.shift(), 10), 1), 5000);
      if (rest.length && /^\d+$/.test(rest[0])) delayMs = Math.min(Math.max(parseInt(rest.shift(), 10), 0), 60000);
      const body = rest.join(' ').trim() || '\u{1F480}';
      if (activeFloods.has(chatJid)) {
        await reply(chatJid, msg, 'Already running. /stop first.');
        return;
      }
      let mentions = [];
      try {
        const meta = await sock.groupMetadata(chatJid);
        mentions = meta.participants.map((p) => p.id).filter(Boolean);
        if (mentions.length > 150) mentions = mentions.slice(0, 150);
      } catch (e) {
        log('metadata error:', e.message);
      }
      await reply(chatJid, msg, `Burst (all mentions): ${count} msgs, ${delayMs}ms gap, ${mentions.length} mentioned.`);
      await flood(chatJid, { count, delayMs, text: body, mentions });
      return;
    }

    case 'buglong':
    case 'longmsg': {
      let size = 60000;
      let rest = [...args];
      if (rest.length && /^\d+$/.test(rest[0])) size = Math.min(Math.max(parseInt(rest.shift(), 10), 1000), 65000);
      const unit = rest.join(' ').trim() || 'X';
      let body;
      try {
        body = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      } catch {
        body = 'X'.repeat(size);
      }
      try {
        const res = await sock.sendMessage(chatJid, { text: body });
        rememberSent(res?.key?.id);
      } catch (e) {
        await reply(chatJid, msg, 'Send failed: ' + e.message);
      }
      return;
    }

    case 'buguser':
    case 'bugdm': {
      const rest = [...args];
      if (!rest.length) {
        await reply(chatJid, msg, 'Usage: /buguser <number> [count] [delayMs] [text]');
        return;
      }
      const rawNumber = rest.shift().replace(/\D/g, '');
      if (!rawNumber) {
        await reply(chatJid, msg, 'Give a number with country code, digits only.');
        return;
      }
      let count = DEFAULT_COUNT;
      let delayMs = DEFAULT_DELAY;
      if (rest.length && /^\d+$/.test(rest[0])) count = Math.min(Math.max(parseInt(rest.shift(), 10), 1), 5000);
      if (rest.length && /^\d+$/.test(rest[0])) delayMs = Math.min(Math.max(parseInt(rest.shift(), 10), 0), 60000);
      const body = rest.join(' ').trim() || '\u{1F480}';
      const target = toUserJid(rawNumber);
      let exists = true;
      try {
        const res = await sock.onWhatsApp(target);
        exists = Array.isArray(res) ? res.some((r) => r.exists) : true;
      } catch {
        exists = true;
      }
      if (!exists) {
        await reply(chatJid, msg, `Not on WhatsApp: ${rawNumber}`);
        return;
      }
      await reply(chatJid, msg, `Burst at ${rawNumber}: ${count} msgs, ${delayMs}ms gap.`);
      await flood(target, { count, delayMs, text: body });
      return;
    }

    case 'bannumber':
    case 'bannum': {
      // Ban a WhatsApp number globally: auto-delete its messages and auto-kick
      // it from groups the bot watches, even if it isn't in this group yet.
      const rest = [...args];
      const raw = rest.length ? rest[0] : '';
      const d = raw.replace(/\D/g, '');
      if (!d || d.length < 6) {
        await reply(chatJid, msg, 'Usage: /bannumber <number with country code>');
        return;
      }
      if (bans.numbers[d]) {
        await reply(chatJid, msg, `Already banned: ${d}`);
        return;
      }
      bans.numbers[d] = { at: Date.now(), group: chatJid };
      saveBans(bans);
      let kicked = false;
      if (isGroup) {
        try {
          const meta = await sock.groupMetadata(chatJid);
          const target = normalizeJid(toUserJid(d));
          const inGroup = meta.participants.some((p) => normalizeJid(p.id) === target);
          if (inGroup && (await isBotGroupAdmin(chatJid))) {
            await sock.groupParticipantsUpdate(chatJid, [target], 'remove');
            kicked = true;
          }
        } catch (e) {
          log('bannumber kick failed:', e.message);
        }
      }
      await reply(chatJid, msg, `Banned number: ${d}${kicked ? ' (kicked from this group)' : ''}`);
      return;
    }

    case 'ban':
    case 'kick': {
      if (!isGroup) {
        await reply(chatJid, msg, 'Groups only.');
        return;
      }
      // Reply to a message forwarded from a channel -> ban that channel.
      const ctx0 = getContextInfo(msg.message);
      if (ctx0.quotedMessage) {
        const chFwd = getForwardedChannelInfo(ctx0.quotedMessage);
        if (chFwd) {
          if (findBannedChannel(chFwd.jid)) {
            await reply(chatJid, msg, `Channel already banned: ${chFwd.name ? `${chFwd.name} (${channelCode(chFwd.jid)})` : channelCode(chFwd.jid)}`);
            return;
          }
          const admin0 = await isBotGroupAdmin(chatJid);
          if (!admin0) {
            await reply(chatJid, msg, 'I need group admin (delete messages) to ban channels.');
            return;
          }
          let name = '';
          try {
            const meta = await sock.newsletterMetadata('jid', chFwd.jid);
            name = meta?.name || '';
          } catch {}
          name = chFwd.name || name;
          bans.channels[chFwd.jid] = { at: Date.now(), group: chatJid, name, code: channelCode(chFwd.jid) };
          saveBans(bans);
          const nm = name;
          await reply(chatJid, msg, `Banned channel: ${nm ? `${nm} (${channelCode(chFwd.jid)})` : channelCode(chFwd.jid)}`);
          return;
        }
      }
      let targets = getMentions(msg.message);
      // also allow plain numbers as args
      for (const a of args) {
        const d = a.replace(/\D/g, '');
        if (d.length >= 6 && !targets.some((t) => digitsOf(t) === d)) {
          targets.push(toUserJid(d));
        }
      }
      targets = targets.map(normalizeJid).filter(Boolean);
      // never ban the bot itself
      const me = jidNormalizedUser(sock.user?.id || '');
      targets = targets.filter((t) => t !== me);
      if (!targets.length) {
        await reply(chatJid, msg, 'Mention someone or reply to their message.');
        return;
      }
      const admin = await isBotGroupAdmin(chatJid);
      if (!admin) {
        await reply(chatJid, msg, 'I need group admin (remove members) to ban.');
        return;
      }
      try {
        await sock.groupParticipantsUpdate(chatJid, targets, 'remove');
      } catch (e) {
        await reply(chatJid, msg, 'Kick failed: ' + e.message);
        return;
      }
      for (const t of targets) {
        bans.numbers[digitsOf(t)] = { at: Date.now(), group: chatJid };
      }
      saveBans(bans);
      await reply(chatJid, msg, `Banned: ${targets.map(digitsOf).join(', ')}`);
      return;
    }

    case 'banchannel':
    case 'chban': {
      if (!isGroup) {
        await reply(chatJid, msg, 'Groups only. Channel bans apply to forwards in groups.');
        return;
      }
      // Collect channel refs from: forwarded-message metadata, the quoted
      // message, links / raw ids in the arguments, and the message text.
      const refs = new Set();
      const fwd = getForwardedChannelInfo(msg.message);
      if (fwd) refs.add(fwd.jid);

      const ctx = getContextInfo(msg.message);
      if (ctx.quotedMessage) {
        const quotedFwd = getForwardedChannelInfo(ctx.quotedMessage);
        if (quotedFwd) refs.add(quotedFwd.jid);
        for (const r of getChannelRefsFromText(getText(ctx.quotedMessage))) refs.add(r);
      }
      for (const r of getChannelRefsFromText(args.join(' '))) refs.add(r);
      for (const a of args) {
        const j = channelJidFromInvite(a);
        if (j) refs.add(j);
      }

      // If the user replied to / forwarded a message, every channel found in
      // contextInfo is treated as a forward source -> ban all of them.
      const list = [...refs].filter(Boolean);
      if (!list.length) {
        await reply(
          chatJid,
          msg,
          'Reply to a forwarded channel post, or give a channel link:\n/banchannel https://whatsapp.com/channel/XXXX\n/banchannel 120363000000000000@newsletter'
        );
        return;
      }

      const admin = await isBotGroupAdmin(chatJid);
      if (!admin) {
        await reply(chatJid, msg, 'I need group admin (delete messages) to ban channels.');
        return;
      }

      const names = [];
      for (const raw of list) {
        let jid = raw;
        let name = '';
        let code = channelCode(raw);
        if (/^\d+$/.test(code)) {
          try {
            const meta = await sock.newsletterMetadata('jid', jid);
            name = meta?.name || '';
          } catch {}
        } else {
          const resolved = await resolveChannelJid(raw);
          if (resolved) {
            jid = resolved.jid;
            name = resolved.name || '';
            code = resolved.code || code;
          }
        }
        bans.channels[jid] = { at: Date.now(), group: chatJid, name, code };
        names.push(name ? `${name} (${code})` : code);
      }
      saveBans(bans);

      // Also remove messages already posted in this group that came from
      // those channels, if we can see them in the quote context only.
      await reply(chatJid, msg, `Banned channel(s): ${names.join(', ')}\nAny message forwarded from them will be deleted.`);
      return;
    }

    case 'unbanchannel':
    case 'chunban': {
      const argText = args.join(' ');
      const refs = new Set(getChannelRefsFromText(argText));
      for (const a of args) {
        const j = channelJidFromInvite(a);
        if (j) refs.add(j);
      }
      const list = [...refs].filter(Boolean);
      if (!list.length) {
        await reply(chatJid, msg, 'Usage: /unbanchannel <channel link or id>');
        return;
      }
      const removed = [];
      for (const raw of list) {
        // Try the input as-is, then the resolved numeric JID, then by code.
        let hit = null;
        if (bans.channels[raw]) hit = raw;
        if (!hit) {
          const resolved = await resolveChannelJid(raw);
          if (resolved && bans.channels[resolved.jid]) hit = resolved.jid;
        }
        if (!hit) {
          const code = channelCode(raw);
          for (const [key, info] of Object.entries(bans.channels)) {
            if (info?.code === code || channelCode(key) === code) {
              hit = key;
              break;
            }
          }
        }
        if (hit) {
          delete bans.channels[hit];
          removed.push(hit);
        }
      }
      saveBans(bans);
      await reply(
        chatJid,
        msg,
        removed.length
          ? `Unbanned channel(s): ${removed.map(channelCode).join(', ')}`
          : 'None of those channels were in the ban list.'
      );
      return;
    }

    case 'channellist':
    case 'channelbanlist': {
      const entries = Object.entries(bans.channels);
      if (!entries.length) {
        await reply(chatJid, msg, 'Channel ban list is empty.');
        return;
      }
      const lines = entries.map(([jid, info]) => {
        const label = info?.name ? `${info.name} — ${channelCode(jid)}` : channelCode(jid);
        return label;
      });
      await reply(chatJid, msg, `Banned channels:\n${lines.join('\n')}`);
      return;
    }

    case 'unban': {
      const d = (args[0] || '').replace(/\D/g, '');
      if (!d) {
        await reply(chatJid, msg, 'Usage: /unban <number>');
        return;
      }
      if (bans.numbers[d]) {
        delete bans.numbers[d];
        saveBans(bans);
        await reply(chatJid, msg, `Unbanned: ${d}`);
      } else {
        await reply(chatJid, msg, `Not in ban list: ${d}`);
      }
      return;
    }

    case 'banlist': {
      const nums = Object.keys(bans.numbers);
      await reply(chatJid, msg, nums.length ? `Ban list:\n${nums.join('\n')}` : 'Ban list is empty.');
      return;
    }

    case 'banall': {
      if (!isGroup) {
        await reply(chatJid, msg, 'Groups only.');
        return;
      }
      const admin = await isBotGroupAdmin(chatJid);
      if (!admin) {
        await reply(chatJid, msg, 'I need group admin (remove members) to ban.');
        return;
      }
      let meta;
      try {
        meta = await sock.groupMetadata(chatJid);
      } catch (e) {
        await reply(chatJid, msg, 'Could not read group: ' + e.message);
        return;
      }
      const me = jidNormalizedUser(sock.user?.id || '');
      const keep = new Set([me, normalizeJid(senderJid)]);
      const targets = meta.participants
        .filter((p) => !p.admin && !keep.has(jidNormalizedUser(p.id)))
        .map((p) => p.id);
      if (!targets.length) {
        await reply(chatJid, msg, 'No non-admin members to remove.');
        return;
      }
      await reply(chatJid, msg, `Removing ${targets.length} members...`);
      const chunk = 50;
      for (let i = 0; i < targets.length; i += chunk) {
        try {
          await sock.groupParticipantsUpdate(chatJid, targets.slice(i, i + chunk), 'remove');
        } catch (e) {
          log('banall chunk failed:', e.message);
        }
        await delay(500);
      }
      await reply(chatJid, msg, 'Done.');
      return;
    }

    default:
      return; // unknown command: ignore silently
  }
}

// ---------------------------------------------------------------------------
// Message handler
// ---------------------------------------------------------------------------
// If a group message was forwarded from a banned channel (or links to one),
// delete it.
async function enforceChannelBan(msg, chatJid) {
  if (!chatJid.endsWith('@g.us')) return false;
  if (msg.key.fromMe) return false;
  const sender = msg.key.participant || msg.key.remoteJid;
  if (sender && isListedOwner(sender)) return false;
  const fwd = getForwardedChannelInfo(msg.message);
  let hitJid = fwd && findBannedChannel(fwd.jid) ? fwd.jid : null;
  if (!hitJid) {
    for (const ref of getChannelRefsFromText(getText(msg.message))) {
      if (findBannedChannel(ref)) {
        hitJid = ref;
        break;
      }
    }
  }
  if (!hitJid) return false;
  try {
    await sock.sendMessage(chatJid, { delete: msg.key });
    log('deleted message from banned channel', hitJid, 'in', chatJid);
  } catch (e) {
    log('channel ban delete failed:', e.message);
  }
  return true;
}

// Banned numbers: drop their messages and kick them out of the group again
// if they are still in it (e.g. the ban was added after they joined).
async function enforceNumberBan(msg, chatJid) {
  if (msg.key.fromMe) return false;
  const sender = chatJid.endsWith('@g.us') ? msg.key.participant : msg.key.remoteJid;
  if (!sender || !findBannedNumber(sender)) return false;
  if (isListedOwner(sender)) return false;
  if (!chatJid.endsWith('@g.us')) {
    log('ignored DM from banned number', digitsOf(sender));
    return true;
  }
  try {
    await sock.sendMessage(chatJid, { delete: msg.key });
  } catch (e) {
    log('number ban delete failed:', e.message);
  }
  try {
    if (await isBotGroupAdmin(chatJid)) {
      await sock.groupParticipantsUpdate(chatJid, [sender], 'remove');
      log('removed banned participant on message:', digitsOf(sender), 'in', chatJid);
    }
  } catch (e) {
    log('number ban kick failed:', e.message);
  }
  return true;
}

async function onMessagesUpsert(upsert) {
  if (upsert.type !== 'notify') return;
  for (const msg of upsert.messages) {
    if (!msg.message) continue;
    if (!msg.key?.remoteJid) continue;
    if (msg.key.remoteJid === 'status@broadcast') continue;
    if (msg.key.id && sentIds.has(msg.key.id)) continue;

    const chatJidEarly = msg.key.remoteJid;
    const bannedChannelMsg = await enforceChannelBan(msg, chatJidEarly);
    if (bannedChannelMsg) continue;
    const bannedNumberMsg = await enforceNumberBan(msg, chatJidEarly);
    if (bannedNumberMsg) continue;

    const text = getText(msg.message);
    if (!text) continue;
    const parsed = parsePrefix(text);
    if (!parsed) continue;

    const chatJid = msg.key.remoteJid;
    const senderJid = msg.key.fromMe ? normalizeJid(sock.user?.id) : msg.key.participant || chatJid;
    if (!ownerAllowedForCall(msg, senderJid)) continue;

    const parts = parsed.rest.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const cmd = parts.shift();
    try {
      await handleCommand(msg, chatJid, senderJid, cmd, parts, parsed.rest);
    } catch (e) {
      log('command error:', e.message);
      try {
        await reply(chatJid, msg, 'Error: ' + e.message);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------
let pairRequested = false;

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: state.keys,
    },
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', onMessagesUpsert);

  // Auto-remove banned numbers when they join a group
  sock.ev.on('group-participants.update', async (update) => {
    try {
      if (update.action !== 'add') return;
      const toRemove = (update.participants || []).filter((p) => bans.numbers[digitsOf(p)]);
      if (!toRemove.length) return;
      const admin = await isBotGroupAdmin(update.id);
      if (!admin) return;
      await sock.groupParticipantsUpdate(update.id, toRemove, 'remove');
      log('auto-removed banned participants:', toRemove.join(', '));
    } catch (e) {
      log('group-participants handler error:', e.message);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (PAIR_NUMBER) {
        if (!pairRequested) {
          pairRequested = true;
          setTimeout(async () => {
            try {
              const code = await sock.requestPairingCode(PAIR_NUMBER);
              log(`PAIRING CODE: ${code}`);
              await notifyTG(`WhatsApp pairing code: ${code}\nOn the phone: WhatsApp → Settings → Linked devices → Link with phone number → enter the code.`);
            } catch (e) {
              log('pairing code error:', e.message);
              pairRequested = false;
            }
          }, 2000);
        }
      } else {
        console.log('\nScan this QR with WhatsApp → Linked devices → Link a device:\n');
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      startedAt = Date.now();
      log('Connected as', sock.user?.id);
      await notifyTG(`WhatsApp bot connected: ${sock.user?.id || ''}`);
      // Set presence to available
      try {
        await sock.sendPresenceUpdate('available');
      } catch {}
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || 'unknown';
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      log(`Connection closed: ${reason} (status ${statusCode})`);
      if (loggedOut) {
        log('Logged out — clearing session so the next start shows a fresh QR.');
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        } catch {}
        await notifyTG('WhatsApp bot logged out. Session cleared — restart to pair again.');
        return;
      }
      reconnectAttempts++;
      const wait = Math.min(3000 + reconnectAttempts * 2000, 30000);
      log(`Reconnecting in ${wait}ms...`);
      setTimeout(() => {
        start().catch((e) => log('restart failed:', e.message));
      }, wait);
    }
  });
}

process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.message || e));
process.on('uncaughtException', (e) => log('uncaughtException:', e?.message || e));

start().catch((e) => {
  log('fatal:', e?.stack || e);
  process.exit(1);
});
