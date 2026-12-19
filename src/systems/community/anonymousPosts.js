'use strict';

// Who wrote each anonymous post (the 匿名投稿 panel, anonymousPanel.js), so that a server's managers can find the
// author of a post that breaks the rules with /anon-panel lookup. Nobody else is ever told: the post itself shows the
// text and its number only.
//
// Each server numbers its posts from 1 (#1, #2, …); the next number is kept even after the posts it counted are
// forgotten, so a number is not given twice while the file lasts. A post is remembered for RETENTION_MS (30 days)
// after it was posted and then forgotten: it is dropped when the store is used and when the file is written, and a
// lookup of it says it is gone. At most MAX_POSTS_PER_GUILD posts a server and MAX_GUILDS servers are kept; past a
// cap the oldest post goes first.
//
// The records are kept in anonymousPosts.json (retainedJsonFile.js: written merged, through a temporary file), so a
// restart does not forget them. A file that is damaged starts from empty (the damaged one is kept as .corrupt), and
// the numbers then start again from 1; one that cannot be read at the moment is not overwritten, and what was
// recorded meanwhile is merged into it once it can be read.

const { retainedDataFile } = require('../../platform/retainedDataSource');
const { createRetainedJsonFile } = require('../../platform/retainedJsonFile');
const defaultLogger = require('../../utils/logger');

const ANONYMOUS_POSTS_FILE = 'anonymousPosts.json';
const ANONYMOUS_POSTS_SCHEMA = 1;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 30;
const MAX_POSTS_PER_GUILD = 5_000;
const MAX_GUILDS = 1_000;
const MAX_NUMBER = 999_999_999;
const ID_PATTERN = /^\d{17,20}$/u;

function isPostNumber(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_NUMBER;
}

// A stored post: [number, authorId, channelId, messageId, postedAtMs].
function parsePost(entry) {
  if (!Array.isArray(entry) || entry.length !== 5) return null;
  const [number, authorId, channelId, messageId, postedAtMs] = entry;
  if (!isPostNumber(number) || !ID_PATTERN.test(String(authorId)) || !ID_PATTERN.test(String(channelId)) ||
      !ID_PATTERN.test(String(messageId)) || !Number.isSafeInteger(postedAtMs) || postedAtMs < 0) {
    return null;
  }
  return { number, authorId, channelId, messageId, postedAtMs };
}

// The servers of a file's content, as Map(guildId -> { next, posts }), or null for a document that is not a version-1
// record or is larger than a file this module writes (it is not read at all, so loading it cannot take long). A post
// or a server that does not fit is dropped.
function parseDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== ANONYMOUS_POSTS_SCHEMA ||
      !value.guilds || typeof value.guilds !== 'object' || Array.isArray(value.guilds)) {
    return null;
  }
  const guildIds = Object.keys(value.guilds);
  if (guildIds.length > MAX_GUILDS * 2) return null;
  const guilds = new Map();
  for (const guildId of guildIds) {
    const stored = value.guilds[guildId];
    if (!ID_PATTERN.test(guildId) || !stored || typeof stored !== 'object' || !Array.isArray(stored.posts) ||
        stored.posts.length > MAX_POSTS_PER_GUILD * 2 || !isPostNumber(stored.next)) {
      continue;
    }
    const posts = stored.posts.map(parsePost).filter(Boolean);
    guilds.set(guildId, { next: stored.next, posts });
  }
  return guilds;
}

function createAnonymousPosts({ filePath = null, now = () => Date.now(), logger = defaultLogger, ...fileOptions } = {}) {
  const file = createRetainedJsonFile({
    name: 'ANONYMOUS_POSTS',
    resolvePath: () => filePath ?? retainedDataFile(ANONYMOUS_POSTS_FILE),
    logger,
    now,
    ...fileOptions,
  });
  // guildId -> { next, posts: [post, …] oldest first }, in the order the servers were last used.
  const guilds = new Map();
  let loaded = false;

  function clock() {
    let value;
    try { value = Number(now()); } catch { value = Number.NaN; }
    return Number.isSafeInteger(value) && value >= 0 ? value : Date.now();
  }

  const isKept = (post, at) => at - post.postedAtMs < RETENTION_MS;

  function prune(at) {
    for (const [guildId, guild] of guilds) {
      guild.posts = guild.posts.filter((post) => isKept(post, at));
      if (guild.posts.length > MAX_POSTS_PER_GUILD) guild.posts = guild.posts.slice(-MAX_POSTS_PER_GUILD);
      // A server with nothing left to look up keeps only its next number, which costs little; the oldest such
      // servers go first when there are too many.
      if (!guild.posts.length && guilds.size > MAX_GUILDS) guilds.delete(guildId);
    }
    while (guilds.size > MAX_GUILDS) guilds.delete(guilds.keys().next().value);
  }

  function describe() {
    const at = clock();
    prune(at);
    const document = { schema: ANONYMOUS_POSTS_SCHEMA, guilds: {} };
    for (const [guildId, guild] of guilds) {
      document.guilds[guildId] = {
        next: guild.next,
        posts: guild.posts.map((post) => [post.number, post.authorId, post.channelId, post.messageId, post.postedAtMs]),
      };
    }
    return document;
  }

  // Takes the servers of a document read from the file into the ones in memory: the larger next number wins, and
  // the posts of both are kept (a number in both is the memory's, which is newer).
  function absorb(stored) {
    for (const [guildId, fromFile] of stored) {
      const known = guilds.get(guildId);
      if (!known) {
        guilds.set(guildId, { next: fromFile.next, posts: fromFile.posts });
        continue;
      }
      const numbers = new Set(known.posts.map((post) => post.number));
      known.posts = [...fromFile.posts.filter((post) => !numbers.has(post.number)), ...known.posts]
        .sort((left, right) => left.postedAtMs - right.postedAtMs);
      known.next = Math.max(known.next, fromFile.next);
    }
    prune(clock());
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    const result = file.load((value) => parseDocument(value), { merge: absorb });
    if (result.state === 'loaded') absorb(result.value);
  }

  function guildOf(guildId) {
    let guild = guilds.get(guildId);
    if (guild) {
      guilds.delete(guildId);
    } else {
      guild = { next: 1, posts: [] };
    }
    guilds.set(guildId, guild);
    return guild;
  }

  // The number the next post of a server gets. It is used up at once, so two posts sent at the same moment never
  // share one, and a post that then fails to send leaves a gap.
  function takeNumber(guildId) {
    if (!ID_PATTERN.test(String(guildId))) throw new TypeError('Anonymous post guild ID is invalid.');
    ensureLoaded();
    const guild = guildOf(guildId);
    const number = guild.next;
    guild.next = number >= MAX_NUMBER ? 1 : number + 1;
    file.markDirty(describe);
    return number;
  }

  // Remembers who wrote a post that was sent.
  function record({ guildId, number, authorId, channelId, messageId }) {
    const post = parsePost([number, String(authorId), String(channelId), String(messageId), clock()]);
    if (!post || !ID_PATTERN.test(String(guildId))) throw new TypeError('Anonymous post record is invalid.');
    ensureLoaded();
    const guild = guildOf(guildId);
    guild.posts = guild.posts.filter((known) => known.number !== number);
    guild.posts.push(post);
    prune(clock());
    file.markDirty(describe);
    return { ...post };
  }

  // The post of a server with that number, or null when there is none or it is older than RETENTION_MS.
  function lookup(guildId, number) {
    ensureLoaded();
    const guild = guilds.get(String(guildId));
    const at = clock();
    const post = guild?.posts.find((known) => known.number === number) || null;
    return post && isKept(post, at) ? { ...post } : null;
  }

  function flush() {
    return file.flush();
  }

  function stats() {
    ensureLoaded();
    let posts = 0;
    for (const guild of guilds.values()) posts += guild.posts.length;
    return { guilds: guilds.size, posts };
  }

  return Object.freeze({ takeNumber, record, lookup, flush, stats });
}

// The one store of this process, made when it is first used (its file is resolved then, not when this module is
// loaded).
let shared = null;

function getAnonymousPosts() {
  if (shared === null) shared = createAnonymousPosts();
  return shared;
}

// Tests install their own store (a temporary file, a clock they control); null puts the shared one back.
function setAnonymousPostsForTests(instance) {
  shared = instance || null;
}

function flushAnonymousPosts() {
  return shared === null ? true : shared.flush();
}

module.exports = {
  ANONYMOUS_POSTS_FILE,
  MAX_POSTS_PER_GUILD,
  RETENTION_DAYS,
  RETENTION_MS,
  createAnonymousPosts,
  flushAnonymousPosts,
  getAnonymousPosts,
  setAnonymousPostsForTests,
};
