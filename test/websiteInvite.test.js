'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PermissionFlagsBits } = require('discord.js');
const {
  INVITE,
  INVITE_GUIDE_URL,
  inviteUrl,
  invitePermissionValue,
  renderInviteAction,
  renderInviteHero,
  renderInvitePermissions,
} = require('../scripts/render-website-guide');
const { COMMAND_CATALOG } = require('../src/platform/catalogs/commandCatalog');

// The homepage invites people to add the bot to their own server. The link is built by scripts/render-website-guide.js
// from INVITE, and these tests hold it to docs/MANAGEMENT_ISOLATION.md ("最小權限建議"): the OAuth2 scopes are `bot` and
// `applications.commands`, the permissions are that document's eight and never more.

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/gu, '\n');
const SAMPLE_ID = '123456789012345678';
const CONFIGURED = Object.freeze({ ...INVITE, clientId: SAMPLE_ID });

function websiteFiles(dir = path.join(ROOT, 'website')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return websiteFiles(full);
    return /\.(html|js|css)$/u.test(entry.name) ? [full] : [];
  });
}

test('the invite asks for exactly the eight permissions of the minimum-permission table, and nothing else', () => {
  const doc = read('docs/MANAGEMENT_ISOLATION.md');
  const table = doc.slice(doc.indexOf('## 最小權限建議'), doc.indexOf('### Intents'));
  const documentedBits = [...table.matchAll(/^\| [^|]+\| (\d+) \|/gmu)].map((match) => BigInt(match[1]));
  assert.equal(documentedBits.length, 8);
  assert.deepEqual(INVITE.permissions.map((permission) => permission.bit).sort(), [...documentedBits].sort());

  const expected = [
    'ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory',
    'AddReactions', 'CreatePublicThreads', 'SendMessagesInThreads',
  ].map((name) => PermissionFlagsBits[name]);
  assert.deepEqual(INVITE.permissions.map((permission) => permission.bit).sort(), [...expected].sort());

  const combined = INVITE.permissions.reduce((sum, permission) => sum | permission.bit, 0n);
  assert.equal(invitePermissionValue(), String(combined), 'no two permissions share a bit');
  assert.equal(invitePermissionValue(), '309237763136');
  assert.ok(doc.includes('`309237763136`（上表八項）'), 'the document names the same combination');

  for (const name of ['Administrator', 'BanMembers', 'KickMembers', 'ModerateMembers', 'ManageGuild', 'ManageRoles', 'ManageMessages', 'ManageChannels', 'ViewAuditLog']) {
    assert.equal(combined & PermissionFlagsBits[name], 0n, `${name} must not be requested`);
  }
  assert.ok(INVITE.permissions.every((permission) => permission.name && permission.use));
});

test('the invite link uses the bot and applications.commands scopes and the minimum permissions', () => {
  assert.deepEqual([...INVITE.scopes], ['bot', 'applications.commands']);
  const url = inviteUrl(CONFIGURED);
  assert.equal(url, `https://discord.com/oauth2/authorize?client_id=${SAMPLE_ID}&scope=bot%20applications.commands&permissions=309237763136`);
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://discord.com');
  assert.equal(parsed.pathname, '/oauth2/authorize');
  assert.equal(parsed.searchParams.get('client_id'), SAMPLE_ID);
  assert.equal(parsed.searchParams.get('scope'), 'bot applications.commands');
  assert.equal(parsed.searchParams.get('permissions'), '309237763136');
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ['client_id', 'permissions', 'scope']);
  assert.ok(read('docs/MANAGEMENT_ISOLATION.md').includes('scope=bot%20applications.commands&permissions=309237763136'),
    'the document shows the same link format');
});

test('without an application ID there is no link, and a value that is not an application ID is refused', () => {
  assert.equal(inviteUrl({ ...INVITE, clientId: '' }), null);
  for (const bad of ['abc', '1234', 'MTIzNDU2Nzg5MDEyMzQ1Njc4.abcdef.token-like-text', '123456789012345678 ', '123456789012345678&permissions=8']) {
    assert.throws(() => inviteUrl({ ...INVITE, clientId: bad }), /application ID/u, bad);
  }
});

test('the hero button and the invite section carry the link only once the application ID is set', () => {
  const pendingHero = renderInviteHero(null, { ...INVITE, clientId: '' }).join('\n');
  assert.match(pendingHero, /href="#invite"/u);
  assert.doesNotMatch(pendingHero, /discord\.com/u);
  const pendingAction = renderInviteAction(null, { ...INVITE, clientId: '' }).join('\n');
  assert.match(pendingAction, /邀請入口準備中/u);
  assert.doesNotMatch(pendingAction, /<a /u);

  const hero = renderInviteHero(null, CONFIGURED).join('\n');
  const action = renderInviteAction(null, CONFIGURED).join('\n');
  for (const html of [hero, action]) {
    assert.match(html, /data-invite-link/u);
    assert.ok(html.includes(`href="${inviteUrl(CONFIGURED).replaceAll('&', '&amp;')}"`));
    assert.match(html, /target="_blank" rel="noopener noreferrer"/u);
  }
  assert.match(action, /\/policies\.html#terms/u);
  assert.match(action, /\/policies\.html#privacy/u);
});

test('the permissions list names every permission and says no administrator is needed', () => {
  const html = renderInvitePermissions(null).join('\n');
  for (const permission of INVITE.permissions) assert.ok(html.includes(`<strong>${permission.name}</strong>`), permission.name);
  assert.match(html, /共 8 項/u);
  assert.match(html, /不需要「管理員」/u);
  assert.ok(html.includes(`href="${INVITE_GUIDE_URL}"`));
  assert.match(INVITE_GUIDE_URL, /^https:\/\/github\.com\/xichengyu810067-lab\/xiaoji-formal\/blob\/main\/docs\/MANAGEMENT_ISOLATION\.md$/u);
});

test('the homepage has the invite button, three steps and the permissions, before the live overview', () => {
  const html = read('website/index.html');
  assert.ok(html.indexOf('id="invite"') > html.indexOf('id="top"'));
  assert.ok(html.indexOf('id="invite"') < html.indexOf('id="live-overview"'));
  assert.equal((html.match(/class="invite-step reveal"/gu) || []).length, 3, 'exactly three steps');
  assert.match(html, /<ol class="invite-steps">/u);
  for (const text of ['按下「邀請小吉」', '選伺服器並授權', '回 Discord 開始設定']) assert.ok(html.includes(text), text);
  assert.match(html, /<a class="nav-invite" href="#invite">邀請小吉<\/a>/u);
  assert.match(html, /<div class="invite-actions reveal">/u);
  assert.match(html, /<details class="invite-permissions reveal">/u);
  // The hero button comes first among the hero buttons.
  const hero = html.slice(html.indexOf('<div class="hero-actions">'), html.indexOf('</div>', html.indexOf('<div class="hero-actions">')));
  assert.ok(hero.indexOf('邀請小吉') > -1 && hero.indexOf('邀請小吉') < hero.indexOf('認識小吉'));

  for (const page of ['guide', 'status', 'policies']) {
    assert.match(read(`website/${page}.html`), /<a class="nav-invite" href="\.\/index\.html#invite">邀請小吉<\/a>/u, page);
  }
});

test('the committed homepage matches the invite settings, and no other file carries an invite link', () => {
  // The structured data in the head (installUrl) and the llms files repeat the link, written by
  // scripts/render-website-seo.js from this same INVITE (test/websiteSeo.test.js checks them). The buttons are the rest.
  const page = read('website/index.html');
  const html = page.replace(/<!-- generated:seo-head:start -->[\s\S]*?<!-- generated:seo-head:end -->/u, '');
  const links = html.match(/https:\/\/discord\.com\/oauth2\/authorize[^"]*/gu) || [];
  const expected = inviteUrl();
  if (expected) {
    assert.deepEqual(links, [expected.replaceAll('&', '&amp;'), expected.replaceAll('&', '&amp;')], 'the hero button and the section button');
    assert.equal((html.match(/data-invite-link/gu) || []).length, 2);
    assert.doesNotMatch(html, /邀請入口準備中/u);
  } else {
    assert.deepEqual(links, [], 'no invite link while the application ID is empty');
    assert.match(html, /邀請入口準備中/u);
  }
  for (const file of websiteFiles().filter((full) => !full.endsWith('index.html'))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /discord\.com\/oauth2/u, path.relative(ROOT, file));
  }
});

test('the support answer for "how do I invite Xiaoji" matches the invite entry', () => {
  const source = read('website/siteSupport.js');
  const faq = /\{ title: '如何邀請小吉？'[^\n]*\}/u.exec(source)?.[0];
  assert.ok(faq, 'the FAQ entry exists');
  assert.doesNotMatch(source, /沒有公開的 Bot OAuth 入口/u);
  assert.match(faq, /「邀請小吉」/u);
  assert.match(faq, /管理伺服器/u);
  assert.match(faq, /不需要「管理員」/u);
  for (const permission of INVITE.permissions) assert.ok(faq.includes(permission.name), permission.name);
  assert.doesNotMatch(faq, /discord\.com|client_id/u, 'the answer sends people to the homepage, not to a copy of the link');
  // The commands the answer names are public ones.
  const publicNames = new Set(COMMAND_CATALOG.filter((entry) => entry.listInHelp && entry.audience !== 'owner').map((entry) => entry.name));
  for (const [, name] of faq.matchAll(/\/([a-z][a-z-]*)/gu)) assert.ok(publicNames.has(name), `/${name}`);
  assert.ok(publicNames.has('set-welcome') && publicNames.has('help'));
});
