'use strict';

// The member levels of each server (levelService.js): its settings and, for every member who earned anything, the
// text and voice points. Only numbers are kept: never what anyone wrote or where they talked.
//
// A server keeps { enabled, notify, channelId } and its members as userId -> [textPoints, voicePoints, lastActiveMs].
// Nothing is recorded for a server that has not turned the levels on; turning them off keeps what was earned. At most
// MAX_GUILDS servers and MAX_MEMBERS members in all are kept; past a cap the member who was active least recently
// goes first (and the server least recently used when there are too many servers).
//
// The records are kept in memberLevels.json (retainedJsonFile.js: written merged, through a temporary file), so a
// restart does not forget them; a change in the last two seconds before a crash is lost. A file that is damaged starts
// from empty (the damaged one is kept as .corrupt); one that cannot be read at the moment is not overwritten, and
// what was earned meanwhile is merged into it once it can be read (the larger count of each member wins).

const { retainedDataFile } = require('../../../platform/retainedDataSource');
const { createRetainedJsonFile } = require('../../../platform/retainedJsonFile');
const defaultLogger = require('../../../utils/logger');
const { LEVEL_KINDS, MAX_POINTS } = require('./levelRules');

const MEMBER_LEVELS_FILE = 'memberLevels.json';
const MEMBER_LEVELS_SCHEMA = 1;
const MAX_GUILDS = 300;
const MAX_MEMBERS = 200_000;
const NOTIFY_MODES = Object.freeze(['here', 'channel', 'off']);
const ID_PATTERN = /^\d{17,20}$/u;
const DEFAULT_SETTINGS = Object.freeze({ enabled: false, notify: 'here', channelId: null, updatedAtMs: 0 });

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_POINTS;
}

function parseSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_SETTINGS };
  const notify = NOTIFY_MODES.includes(value.notify) ? value.notify : DEFAULT_SETTINGS.notify;
  const channelId = ID_PATTERN.test(String(value.channelId ?? '')) ? String(value.channelId) : null;
  return {
    enabled: value.enabled === true,
    notify: notify === 'channel' && !channelId ? 'here' : notify,
    channelId: notify === 'channel' ? channelId : null,
    updatedAtMs: Number.isSafeInteger(value.updatedAtMs) && value.updatedAtMs >= 0 ? value.updatedAtMs : 0,
  };
}

// A stored member: [textPoints, voicePoints, lastActiveMs].
function parseMember(entry) {
  if (!Array.isArray(entry) || entry.length !== 3) return null;
  const [text, voice, lastActiveMs] = entry;
  if (!isCount(text) || !isCount(voice) || !Number.isSafeInteger(lastActiveMs) || lastActiveMs < 0) return null;
  return { text, voice, lastActiveMs };
}

// The servers of a file's content, as Map(guildId -> { settings, members: Map }), or null for a document that is not
// a version-1 record or is larger than a file this module writes. A member or a server that does not fit is dropped.
function parseDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== MEMBER_LEVELS_SCHEMA ||
      !value.guilds || typeof value.guilds !== 'object' || Array.isArray(value.guilds)) {
    return null;
  }
  const guildIds = Object.keys(value.guilds);
  if (guildIds.length > MAX_GUILDS * 2) return null;
  const guilds = new Map();
  let total = 0;
  for (const guildId of guildIds) {
    const stored = value.guilds[guildId];
    if (!ID_PATTERN.test(guildId) || !stored || typeof stored !== 'object' || !stored.members ||
        typeof stored.members !== 'object' || Array.isArray(stored.members)) {
      continue;
    }
    const members = new Map();
    for (const [userId, entry] of Object.entries(stored.members)) {
      if (total >= MAX_MEMBERS * 2) return null;
      const member = ID_PATTERN.test(userId) ? parseMember(entry) : null;
      if (!member) continue;
      members.set(userId, member);
      total += 1;
    }
    guilds.set(guildId, { settings: parseSettings(stored.settings), members });
  }
  return guilds;
}

function createLevelStore({ filePath = null, now = () => Date.now(), logger = defaultLogger, ...fileOptions } = {}) {
  const file = createRetainedJsonFile({
    name: 'MEMBER_LEVELS',
    resolvePath: () => filePath ?? retainedDataFile(MEMBER_LEVELS_FILE),
    logger,
    now,
    ...fileOptions,
  });
  // guildId -> { settings, members: Map(userId -> member) }, in the order the servers were last used.
  const guilds = new Map();
  let memberCount = 0;
  let loaded = false;

  function clock() {
    let value;
    try { value = Number(now()); } catch { value = Number.NaN; }
    return Number.isSafeInteger(value) && value >= 0 ? value : Date.now();
  }

  function recount() {
    memberCount = 0;
    for (const guild of guilds.values()) memberCount += guild.members.size;
  }

  // Drops the member who was active least recently, in any server, until the members fit.
  function trimMembers() {
    while (memberCount > MAX_MEMBERS) {
      let oldest = null;
      for (const [guildId, guild] of guilds) {
        for (const [userId, member] of guild.members) {
          if (!oldest || member.lastActiveMs < oldest.lastActiveMs) oldest = { guildId, userId, lastActiveMs: member.lastActiveMs };
        }
      }
      if (!oldest) break;
      guilds.get(oldest.guildId).members.delete(oldest.userId);
      memberCount -= 1;
    }
  }

  function trimGuilds() {
    while (guilds.size > MAX_GUILDS) guilds.delete(guilds.keys().next().value);
    recount();
  }

  function describe() {
    const document = { schema: MEMBER_LEVELS_SCHEMA, guilds: {} };
    for (const [guildId, guild] of guilds) {
      const members = {};
      for (const [userId, member] of guild.members) members[userId] = [member.text, member.voice, member.lastActiveMs];
      document.guilds[guildId] = { settings: { ...guild.settings }, members };
    }
    return document;
  }

  // Takes the servers of a document read from the file into the ones in memory: the settings changed last win, and
  // each member keeps the larger count of each kind.
  function absorb(stored) {
    for (const [guildId, fromFile] of stored) {
      const known = guilds.get(guildId);
      if (!known) {
        guilds.set(guildId, fromFile);
        continue;
      }
      if (fromFile.settings.updatedAtMs > known.settings.updatedAtMs) known.settings = fromFile.settings;
      for (const [userId, member] of fromFile.members) {
        const mine = known.members.get(userId);
        known.members.set(userId, mine ? {
          text: Math.max(mine.text, member.text),
          voice: Math.max(mine.voice, member.voice),
          lastActiveMs: Math.max(mine.lastActiveMs, member.lastActiveMs),
        } : member);
      }
    }
    trimGuilds();
    trimMembers();
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    const result = file.load((value) => parseDocument(value), { merge: absorb });
    if (result.state === 'loaded') absorb(result.value);
  }

  function requireId(value, label) {
    const id = String(value ?? '');
    if (!ID_PATTERN.test(id)) throw new TypeError(`Member level ${label} is invalid.`);
    return id;
  }

  // The server's record, made and moved to the most recently used end when create is set.
  function guildOf(guildId, { create = false } = {}) {
    let guild = guilds.get(guildId);
    if (!guild) {
      if (!create) return null;
      guild = { settings: { ...DEFAULT_SETTINGS }, members: new Map() };
    } else if (create) {
      guilds.delete(guildId);
    }
    if (create) {
      guilds.set(guildId, guild);
      trimGuilds();
    }
    return guild;
  }

  function getSettings(guildId) {
    ensureLoaded();
    const guild = guilds.get(requireId(guildId, 'guild ID'));
    const { enabled, notify, channelId } = guild?.settings || DEFAULT_SETTINGS;
    return { enabled, notify, channelId };
  }

  // Changes the settings given ({ enabled, notify, channelId }) and returns them all.
  function updateSettings(guildId, changes = {}) {
    ensureLoaded();
    const guild = guildOf(requireId(guildId, 'guild ID'), { create: true });
    const next = { ...guild.settings };
    if (changes.enabled !== undefined) next.enabled = changes.enabled === true;
    if (changes.notify !== undefined) {
      if (!NOTIFY_MODES.includes(changes.notify)) throw new TypeError('Member level notice mode is invalid.');
      next.notify = changes.notify;
      next.channelId = changes.notify === 'channel' ? requireId(changes.channelId, 'notice channel ID') : null;
    }
    next.updatedAtMs = Math.max(clock(), guild.settings.updatedAtMs + 1);
    guild.settings = next;
    file.markDirty(describe);
    return getSettings(guildId);
  }

  // Adds points of one kind to a member of a server whose levels are on; returns { before, after } (the member's
  // points of that kind), or null when the levels of that server are off.
  function addPoints(guildId, userId, kind, points) {
    if (!LEVEL_KINDS.includes(kind)) throw new TypeError('Member level kind is invalid.');
    if (!Number.isSafeInteger(points) || points <= 0) throw new TypeError('Member level points are invalid.');
    ensureLoaded();
    const guildKey = requireId(guildId, 'guild ID');
    const userKey = requireId(userId, 'user ID');
    const guild = guilds.get(guildKey);
    if (!guild?.settings.enabled) return null;
    guildOf(guildKey, { create: true });
    let member = guild.members.get(userKey);
    if (!member) {
      member = { text: 0, voice: 0, lastActiveMs: 0 };
      guild.members.set(userKey, member);
      memberCount += 1;
    }
    const before = member[kind];
    member[kind] = Math.min(MAX_POINTS, before + points);
    member.lastActiveMs = clock();
    trimMembers();
    file.markDirty(describe);
    return { before, after: member[kind] };
  }

  // A member's points: { text, voice } (0 for one who earned nothing).
  function getMember(guildId, userId) {
    ensureLoaded();
    const member = guilds.get(requireId(guildId, 'guild ID'))?.members.get(requireId(userId, 'user ID'));
    return { text: member?.text || 0, voice: member?.voice || 0 };
  }

  // The members of a server with points of a kind, most first (ties: the lower user ID first): [{ userId, points }].
  function ranking(guildId, kind) {
    if (!LEVEL_KINDS.includes(kind)) throw new TypeError('Member level kind is invalid.');
    ensureLoaded();
    const guild = guilds.get(requireId(guildId, 'guild ID'));
    if (!guild) return [];
    return [...guild.members]
      .filter(([, member]) => member[kind] > 0)
      .map(([userId, member]) => ({ userId, points: member[kind] }))
      .sort((left, right) => right.points - left.points ||
        (BigInt(left.userId) < BigInt(right.userId) ? -1 : 1));
  }

  // The servers whose levels are on.
  function enabledGuildIds() {
    ensureLoaded();
    return [...guilds].filter(([, guild]) => guild.settings.enabled).map(([guildId]) => guildId);
  }

  function flush() {
    return file.flush();
  }

  function stats() {
    ensureLoaded();
    return { guilds: guilds.size, members: memberCount };
  }

  return Object.freeze({ addPoints, enabledGuildIds, flush, getMember, getSettings, ranking, stats, updateSettings });
}

// The one store of this process, made when it is first used (its file is resolved then, not when this module is
// loaded).
let shared = null;

function getLevelStore() {
  if (shared === null) shared = createLevelStore();
  return shared;
}

// Tests install their own store (a temporary file, a clock they control); null puts the shared one back.
function setLevelStoreForTests(instance) {
  shared = instance || null;
}

function flushMemberLevels() {
  return shared === null ? true : shared.flush();
}

module.exports = {
  MAX_GUILDS,
  MAX_MEMBERS,
  MEMBER_LEVELS_FILE,
  NOTIFY_MODES,
  createLevelStore,
  flushMemberLevels,
  getLevelStore,
  setLevelStoreForTests,
};
