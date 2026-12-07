const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const commandCatalog = require('../src/platform/catalogs/commandCatalog');
const { PUBLIC_SYSTEM_CATALOG } = require('../src/platform/catalogs/publicFeatureCatalog');
const { findStaleMentions } = require('../scripts/command-doc-checks');
const { faqs } = require('../scripts/build-support-knowledge');
const { buildPublicExportPlan } = require('../scripts/create-public-export');
const { publication } = require('../website/policyPublication');
const { INVITE, inviteUrl } = require('../scripts/render-website-guide');
const {
  EXTERNAL_LINKS,
  GENERATED_FILES,
  SEARCH_AND_ANSWER_AGENTS,
  SHARE_IMAGE,
  SITE_ORIGIN,
  SITE_VERIFICATION,
  SITE_PAGES,
  TRAINING_AGENTS,
  TRAINING_DISALLOWED_PATH,
  UNLISTED_PAGES,
  findWebsiteSeoIssues,
  readStatusApiBase,
  renderSeoFiles,
  shareImageUrl,
  synchronizeWebsiteSeo,
} = require('../scripts/render-website-seo');

// robots.txt, sitemap.xml, llms.txt and llms-full.txt, and the title, description, canonical address, link preview
// tags and structured data in the head of every page, tell search engines and AI readers what the website holds.
// They are generated from the public sources (scripts/render-website-seo.js); these tests check that they are
// current, that every address in them is real, and that they hold nothing that changes between releases or that
// is not public.

const websiteRoot = path.join(__dirname, '..', 'website');
const read = (file) => fs.readFileSync(path.join(websiteRoot, file), 'utf8');
const statusApiBase = readStatusApiBase(websiteRoot);

function copyRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-seo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['siteSupport.js', ...SITE_PAGES.map((page) => page.file), ...GENERATED_FILES]) {
    fs.copyFileSync(path.join(websiteRoot, file), path.join(root, file));
  }
  return root;
}

// A page address under the site, as the file it names in website/ ("/" is index.html).
function websiteFileOf(url) {
  const { pathname } = new URL(url);
  return pathname === '/' ? 'index.html' : pathname.slice(1);
}

function urlsOf(text) {
  return [...text.matchAll(/https?:\/\/[^\s)）」，。、（：；]+/gu)].map(([url]) => url);
}

function decodeEntities(text) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

// The generated blocks of a page, the parts of it this script writes.
function generatedBlocks(file) {
  return [...read(file).matchAll(/<!-- generated:(seo-head|faq-list|home-noscript):start -->([\s\S]*?)<!-- generated:\1:end -->/gu)]
    .map(([, name, body]) => ({ name, body }));
}

function seoHead(file) {
  return generatedBlocks(file).find((block) => block.name === 'seo-head').body;
}

function metaContent(head, key, name) {
  const match = head.match(new RegExp(`<meta ${key}="${name}" content="([^"]*)" />`, 'u'));
  assert.ok(match, `no <meta ${key}="${name}">`);
  return decodeEntities(match[1]);
}

function structuredDataOf(file) {
  const scripts = [...seoHead(file).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gu)];
  assert.equal(scripts.length, 1, `${file}: one structured data script`);
  return JSON.parse(scripts[0][1]);
}

function keysOf(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((entry) => keysOf(entry, found));
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      found.add(key);
      keysOf(entry, found);
    }
  }
  return found;
}

// The groups of a robots.txt: the user agents of each group and its rules.
function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const line of text.split('\n').map((entry) => entry.trim())) {
    if (!line || line.startsWith('#')) {
      current = null;
      continue;
    }
    const [field, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    if (field.toLowerCase() === 'user-agent') {
      if (!current || current.rules.length) groups.push(current = { agents: [], rules: [] });
      current.agents.push(value);
    } else if (current) {
      current.rules.push([field.toLowerCase(), value]);
    }
  }
  return groups;
}

test('the generated files are the current output of npm run site:render', () => {
  assert.deepEqual(findWebsiteSeoIssues(), []);
  for (const file of GENERATED_FILES) {
    assert.ok(!read(file).includes('\r'), `website/${file} must use LF line endings`);
  }
});

test('a stale or missing file is reported and synchronizing fixes it', (t) => {
  t.mock.method(console, 'log', () => {});
  const root = copyRoot(t);
  fs.writeFileSync(path.join(root, 'llms.txt'), 'old\n', 'utf8');
  fs.rmSync(path.join(root, 'sitemap.xml'));
  assert.deepEqual(findWebsiteSeoIssues({ websiteRoot: root }), [
    'website/sitemap.xml is missing; run npm run site:render.',
    'website/llms.txt is out of date with the public sources; run npm run site:render.',
  ]);
  synchronizeWebsiteSeo({ websiteRoot: root });
  assert.deepEqual(findWebsiteSeoIssues({ websiteRoot: root }), []);
  for (const file of GENERATED_FILES) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), read(file));
});

test('the status API address comes from the pages, not from the script', (t) => {
  const root = copyRoot(t);
  const index = path.join(root, 'index.html');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace(statusApiBase, 'https://status.example.test'), 'utf8');
  const files = renderSeoFiles({ websiteRoot: root });
  assert.ok(files['llms.txt'].includes('https://status.example.test/api/public/overview'));
  assert.ok(!files['llms.txt'].includes(statusApiBase));
  assert.ok(!files['llms-full.txt'].includes(statusApiBase));
});

test('the site address is one https origin without a trailing slash', () => {
  assert.match(SITE_ORIGIN, /^https:\/\/[a-z0-9.-]+$/u);
});

test('the sitemap lists every page of the site once, at its canonical address, and nothing else', () => {
  const sitemap = read('sitemap.xml');
  const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].map(([, url]) => url);
  assert.deepEqual(locations, SITE_PAGES.map((page) => `${SITE_ORIGIN}${page.path}`));
  assert.equal(new Set(locations).size, locations.length);
  for (const location of locations) {
    assert.ok(fs.existsSync(path.join(websiteRoot, websiteFileOf(location))), `${location} names no file in website/`);
  }
  // A new page that is not in SITE_PAGES would never reach a search engine.
  const pages = fs.readdirSync(websiteRoot).filter((file) => file.endsWith('.html')).sort();
  assert.deepEqual(pages, [...SITE_PAGES.map((page) => page.file), ...UNLISTED_PAGES].sort());
  for (const page of SITE_PAGES) assert.equal(websiteFileOf(`${SITE_ORIGIN}${page.path}`), page.file);
});

test('the host settings add the response headers and never cache the font', () => {
  const settings = JSON.parse(read('vercel.json'));
  const rules = new Map(settings.headers.map((rule) => [rule.source, Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]))]));
  assert.deepEqual(Object.keys(rules.get('/(.*)')).sort(), ['Permissions-Policy', 'Referrer-Policy', 'X-Content-Type-Options', 'X-Frame-Options']);
  assert.equal(rules.get('/(.*)')['X-Content-Type-Options'], 'nosniff');
  // The font is a subset of the website's text: its name stays and its content changes, so a cached copy would
  // lack the new characters. Every rule that sets Cache-Control has to leave /assets/fonts/ out.
  for (const [source, headers] of rules) {
    if (!headers['Cache-Control']) continue;
    assert.doesNotMatch('/assets/fonts/xiaoji-hand.woff2', new RegExp(`^${source}$`, 'u'), source);
    assert.match(headers['Cache-Control'], /^public, max-age=\d+/u);
  }
  assert.match('/assets/xiaoji-hero.png', new RegExp(`^${[...rules.keys()].find((source) => source.startsWith('/assets/'))}$`, 'u'));
});

test('the page for a missing address stays out of search results and works at any depth', () => {
  assert.deepEqual([...UNLISTED_PAGES], ['404.html']);
  const html = read('404.html');
  assert.match(html, /<meta name="robots" content="noindex" \/>/u);
  assert.doesNotMatch(html, /rel="canonical"|generated:seo-head|application\/ld\+json/u);
  for (const file of ['sitemap.xml', 'llms.txt', 'llms-full.txt']) assert.doesNotMatch(read(file), /404\.html/u, file);
  // The host serves this file for /a/b/c as well, so an address relative to the page would point nowhere.
  const addresses = [...html.matchAll(/\b(?:href|src)="([^"]+)"/gu)].map(([, address]) => address);
  assert.ok(addresses.length > 10);
  for (const address of addresses) assert.match(address, /^(?:\/|#|https:\/\/)/u, address);
  for (const target of ['/', '/guide.html', '/faq.html', '/status.html']) assert.ok(addresses.includes(target), target);
});

test('robots.txt points to the sitemap, allows every public page and keeps the artwork from training crawlers', () => {
  const robots = read('robots.txt');
  assert.deepEqual([...robots.matchAll(/^Sitemap: (.+)$/gmu)].map(([, url]) => url), [`${SITE_ORIGIN}/sitemap.xml`]);
  const groups = parseRobots(robots);
  const groupOf = (agent) => groups.find((group) => group.agents.includes(agent));
  assert.deepEqual(groupOf('*').rules, [['allow', '/']]);
  for (const agent of SEARCH_AND_ANSWER_AGENTS) {
    assert.deepEqual(groupOf(agent)?.rules, [['allow', '/']], `${agent} is allowed everywhere`);
  }
  for (const agent of TRAINING_AGENTS) {
    assert.deepEqual(groupOf(agent)?.rules, [['allow', '/'], ['disallow', TRAINING_DISALLOWED_PATH]], `${agent} may read pages, not the artwork`);
  }
  // The pages themselves are never blocked for any crawler.
  for (const group of groups) {
    for (const [field, value] of group.rules) {
      if (field === 'disallow') assert.equal(value, TRAINING_DISALLOWED_PATH);
    }
  }
  assert.ok(fs.existsSync(path.join(websiteRoot, 'assets')), 'the disallowed folder is the artwork folder');
});

test('llms.txt follows the llms.txt layout and lists every page, the full text and the live API', () => {
  const text = read('llms.txt');
  const lines = text.split('\n');
  assert.match(lines[0], /^# 小吉 Discord Bot/u);
  assert.match(lines[2], /^> /u);
  assert.equal(lines.filter((line) => line.startsWith('# ')).length, 1, 'one top-level heading');
  for (const page of SITE_PAGES) assert.ok(text.includes(`[${page.label}](${SITE_ORIGIN}${page.path})`), page.label);
  assert.ok(text.includes(`(${SITE_ORIGIN}/llms-full.txt)`));
  assert.ok(text.includes(`${statusApiBase}/api/public/overview`));
  assert.ok(text.includes(`${statusApiBase}/api/public/status`));
  assert.ok(text.includes(EXTERNAL_LINKS.releases));
  for (const system of PUBLIC_SYSTEM_CATALOG) {
    for (const feature of system.features) assert.ok(text.includes(feature.name), `llms.txt names ${feature.name}`);
  }
});

test('llms.txt and llms-full.txt give the invite link and the permissions of the homepage button', () => {
  assert.ok(inviteUrl(), 'the invite is open, so there is a link to give');
  for (const file of ['llms.txt', 'llms-full.txt']) {
    const text = read(file);
    assert.ok(text.includes('## 邀請小吉\n'), `${file} has an invite section`);
    assert.ok(text.includes(inviteUrl()), `${file} holds the same invite link as the homepage`);
    assert.ok(text.includes(`${SITE_ORIGIN}/#invite`), `${file} names the invite section of the homepage`);
    assert.ok(text.includes(`要求的權限共 ${INVITE.permissions.length} 項`), `${file} counts the permissions`);
    assert.ok(text.includes('不需要「管理員」'), `${file} says the invite needs no administrator permission`);
    for (const permission of INVITE.permissions) assert.ok(text.includes(permission.name), `${file} names ${permission.name}`);
  }
  for (const permission of INVITE.permissions) {
    assert.ok(read('llms-full.txt').includes(`  - ${permission.name}：${permission.use}`), `${permission.name}: use`);
  }
  // The link of the files is the link of the homepage button, not a copy that can drift.
  assert.ok(read('index.html').includes(inviteUrl().replaceAll('&', '&amp;')));
});

test('every address in the llms files is a page of this site, a file in website/ or an official place', () => {
  const external = new Set([
    ...Object.values(EXTERNAL_LINKS),
    inviteUrl(),
    `${statusApiBase}/api/public/overview`,
    `${statusApiBase}/api/public/status`,
  ]);
  const ids = (file) => new Set([...read(file).matchAll(/\bid="([^"]+)"/gu)].map(([, id]) => id));
  for (const file of ['llms.txt', 'llms-full.txt']) {
    const urls = urlsOf(read(file));
    assert.ok(urls.length > 0);
    for (const url of urls) {
      const [address, fragment] = url.split('#');
      if (address.startsWith(`${SITE_ORIGIN}/`)) {
        const page = websiteFileOf(address);
        assert.ok(fs.existsSync(path.join(websiteRoot, page)), `${file}: ${url} names no file in website/`);
        if (fragment) assert.ok(ids(page).has(fragment), `${file}: ${url} names no section of ${page}`);
      } else {
        assert.ok(external.has(address), `${file}: ${url} is not an official address`);
      }
    }
  }
});

test('llms-full.txt holds every public feature, public command, question and policy section', () => {
  const text = read('llms-full.txt');
  for (const system of PUBLIC_SYSTEM_CATALOG) {
    for (const feature of system.features) {
      assert.ok(text.includes(`#### ${feature.name}\n`), feature.name);
      assert.ok(text.includes(feature.purpose.replace(/\s+/gu, ' ')), `${feature.name}: purpose`);
      assert.ok(text.includes(feature.limitation.replace(/\s+/gu, ' ')), `${feature.name}: limitation`);
    }
  }
  for (const command of commandCatalog.COMMAND_CATALOG.filter((entry) => entry.listInHelp && entry.audience !== 'owner')) {
    assert.ok(text.includes(`\`/${command.name}`), `/${command.name}`);
  }
  for (const [question, answer] of faqs(read('siteSupport.js'))) {
    assert.ok(text.includes(`### ${question}\n${answer}`), `FAQ: ${question}`);
  }
  for (const [, heading] of read('policies.html').matchAll(/<section id="[^"]+" class="policy-page-section"><h2>([^<]+)<\/h2>/gu)) {
    assert.ok(text.includes(`### ${heading}（`), `policy: ${heading}`);
  }
  assert.ok(text.includes(publication.displayText));
});

test('the generated files hold nothing that changes between releases', () => {
  for (const file of ['llms.txt', 'llms-full.txt']) {
    const text = read(file);
    // The only number with dots is the version of the policy text, which the policy page itself shows.
    const versions = new Set([...text.matchAll(/\b\d+\.\d+\.\d+\b/gu)].map(([version]) => version));
    for (const version of versions) assert.equal(version, publication.version, `${file}: ${version} is a fixed version`);
    assert.doesNotMatch(text, /\d+\s*(?:個|台|座)\s*(?:伺服器|群組|Discord)/u, `${file} must not state a server count`);
    assert.doesNotMatch(text, /adoptedCount\s*[:=：]\s*\d/u, `${file} must not state a live value`);
    assert.doesNotMatch(text, /最新版本\s*[:：]?\s*v?\d|目前版本\s*[:：]?\s*v?\d/u, `${file} must not state the current version`);
  }
});

// The only ID that may appear is the application ID of the bot inside its own invite link, which the homepage
// button shows as well.
function withoutInviteLinkId(text) {
  return text.replaceAll(`client_id=${INVITE.clientId}`, 'client_id=APPLICATION_ID');
}

test('the generated files and blocks hold nothing private', () => {
  const texts = [
    ...GENERATED_FILES.map((file) => [file, read(file)]),
    ...SITE_PAGES.flatMap((page) => generatedBlocks(page.file).map((block) => [`${page.file} (${block.name})`, block.body])),
  ];
  for (const [name, text] of texts) {
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u, `${name} must not repeat an e-mail address`);
    assert.doesNotMatch(withoutInviteLinkId(text), /\b\d{17,20}\b/u, `${name} must not hold a Discord ID`);
    assert.doesNotMatch(text, /\bprivate\/|XIAOJI_[A-Z_]+|\btools\/|\.env\b|\bdata\/private/u, `${name} must not name a private path or setting`);
    if (name.startsWith('llms')) {
      assert.deepEqual([...new Set(findStaleMentions(text, commandCatalog))], [], `${name} must mention public commands only`);
    }
  }
});

test('each page has one title, one description and one canonical address, all written by the generator', () => {
  for (const page of SITE_PAGES) {
    const html = read(page.file);
    const head = seoHead(page.file);
    const outside = html.replace(/<!-- generated:seo-head:start -->[\s\S]*?<!-- generated:seo-head:end -->/u, '');
    for (const pattern of [/<title\b/u, /name="description"/u, /rel="canonical"/u, /property="og:/u, /name="twitter:/u, /ld\+json/u]) {
      assert.doesNotMatch(outside, pattern, `${page.file}: ${pattern} is written outside the generated seo-head block`);
    }
    assert.equal(head.match(/<title>/gu).length, 1, `${page.file}: one title`);
    assert.equal(head.match(/name="description"/gu).length, 1, `${page.file}: one description`);
    assert.equal(head.match(/rel="canonical"/gu).length, 1, `${page.file}: one canonical address`);
  }
});

test('titles and descriptions are distinct, fit a search result and state no price', () => {
  const titles = SITE_PAGES.map((page) => page.title);
  const descriptions = SITE_PAGES.map((page) => page.description);
  assert.equal(new Set(titles).size, titles.length);
  assert.equal(new Set(descriptions).size, descriptions.length);
  for (const page of SITE_PAGES) {
    assert.ok(page.title.includes('小吉'), `${page.file}: the title names the bot`);
    assert.ok([...page.title].length <= 40, `${page.file}: the title is too long for a search result`);
    assert.ok([...page.description].length >= 30 && [...page.description].length <= 120, `${page.file}: the description should be 30 to 120 characters`);
    assert.doesNotMatch(`${page.title}${page.description}`, /免費|收費|價格|付費|訂閱|NT\$|\$\d/u, `${page.file}: no price or free claim`);
    const html = read(page.file);
    assert.ok(html.includes(`<title>${page.title}</title>`), `${page.file}: the title is the generated one`);
    assert.equal(metaContent(seoHead(page.file), 'name', 'description'), page.description);
  }
});

// The width and height of a JPEG, read from its first start-of-frame marker (SOF0 to SOF15, without the DHT, JPG and
// DAC markers that share the range).
function jpegSize(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8, 'the link preview picture is a JPEG');
  let offset = 2;
  while (offset + 9 < bytes.length) {
    assert.equal(bytes[offset], 0xff, 'JPEG markers follow one another');
    const marker = bytes[offset + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  throw new Error('the JPEG has no start-of-frame marker');
}

test('canonical address, Open Graph tags and the link preview picture agree with the sitemap', () => {
  const sitemap = read('sitemap.xml');
  for (const page of SITE_PAGES) {
    const head = seoHead(page.file);
    const canonical = decodeEntities(head.match(/<link rel="canonical" href="([^"]+)" \/>/u)[1]);
    assert.equal(canonical, `${SITE_ORIGIN}${page.path}`);
    assert.ok(sitemap.includes(`<loc>${canonical}</loc>`), `${page.file}: the canonical address is in the sitemap`);
    assert.equal(metaContent(head, 'property', 'og:url'), canonical);
    assert.equal(metaContent(head, 'property', 'og:title'), page.title);
    assert.equal(metaContent(head, 'property', 'og:description'), page.description);
    assert.equal(metaContent(head, 'property', 'og:type'), 'website');
    assert.equal(metaContent(head, 'property', 'og:locale'), 'zh_TW');
    assert.equal(metaContent(head, 'property', 'og:image'), shareImageUrl());
    assert.equal(metaContent(head, 'name', 'twitter:card'), SHARE_IMAGE.card);
  }
  const picture = path.join(websiteRoot, SHARE_IMAGE.file);
  assert.ok(fs.existsSync(picture), 'the link preview picture is a file of the website');
  // The size written in the tags is the size of the JPEG: its start-of-frame marker holds the height, then the width.
  const { width, height } = jpegSize(fs.readFileSync(picture));
  assert.equal(width, SHARE_IMAGE.width);
  assert.equal(height, SHARE_IMAGE.height);
  // The size link previews show large; a smaller picture would be drawn as a thumbnail instead.
  assert.deepEqual([SHARE_IMAGE.width, SHARE_IMAGE.height, SHARE_IMAGE.card], [1200, 630, 'summary_large_image']);
  assert.ok(fs.statSync(picture).size < 300 * 1024, 'link previews fetch the picture, so it stays small');
  assert.ok(SHARE_IMAGE.alt.length > 0);
});

test('only the homepage carries the Search Console ownership tag, once, as the generator writes it', () => {
  assert.match(SITE_VERIFICATION.google, /^[A-Za-z0-9_-]{30,64}$/u);
  for (const page of SITE_PAGES) {
    const tags = seoHead(page.file).match(/<meta name="google-site-verification" content="[^"]*" \/>/gu) || [];
    if (page.file === 'index.html') {
      assert.deepEqual(tags, [`<meta name="google-site-verification" content="${SITE_VERIFICATION.google}" />`]);
    } else {
      assert.deepEqual(tags, [], `${page.file}: the tag belongs on the homepage only`);
    }
  }
  // It sits in the generated block: nothing outside it may carry a second copy.
  assert.doesNotMatch(read('index.html').replace(/<!-- generated:seo-head:start -->[\s\S]*?<!-- generated:seo-head:end -->/u, ''), /google-site-verification/u);
});

test('the structured data of every page parses, matches the page and declares nothing that goes stale', () => {
  const forbidden = ['offers', 'price', 'priceCurrency', 'softwareVersion', 'aggregateRating', 'review', 'ratingValue', 'isAccessibleForFree', 'dateModified', 'datePublished', 'email', 'telephone'];
  const official = new Set(Object.values(EXTERNAL_LINKS));
  for (const page of SITE_PAGES) {
    const data = structuredDataOf(page.file);
    assert.equal(data['@context'], 'https://schema.org');
    const graph = data['@graph'];
    const webPage = graph.find((node) => node['@id'] === `${SITE_ORIGIN}${page.path}#webpage`);
    assert.equal(webPage['@type'], page.type);
    assert.equal(webPage.url, `${SITE_ORIGIN}${page.path}`);
    assert.equal(webPage.name, page.title);
    assert.equal(webPage.description, page.description);
    assert.equal(webPage.inLanguage, 'zh-Hant');
    for (const key of keysOf(data)) assert.ok(!forbidden.includes(key), `${page.file}: structured data must not declare ${key}`);
    if (page.file === 'index.html') {
      const software = graph.find((node) => node['@type'] === 'SoftwareApplication');
      const website = graph.find((node) => node['@type'] === 'WebSite');
      assert.equal(website.url, `${SITE_ORIGIN}/`);
      assert.ok(website.alternateName.includes('Xiaoji'));
      assert.equal(software.operatingSystem, 'Discord');
      assert.equal(software.installUrl, inviteUrl());
      assert.deepEqual(software.featureList, PUBLIC_SYSTEM_CATALOG.flatMap((system) => system.features.map((feature) => feature.name)));
      assert.deepEqual(software.sameAs, [EXTERNAL_LINKS.repository, EXTERNAL_LINKS.community]);
      for (const address of software.sameAs) assert.ok(official.has(address));
      assert.equal(software.softwareHelp.url, `${SITE_ORIGIN}/faq.html`);
    } else {
      const breadcrumb = graph.find((node) => node['@type'] === 'BreadcrumbList');
      assert.deepEqual(breadcrumb.itemListElement.map((item) => item.item), [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}${page.path}`]);
      assert.deepEqual(breadcrumb.itemListElement.map((item) => item.position), [1, 2]);
      assert.equal(webPage.breadcrumb['@id'], breadcrumb['@id']);
    }
  }
});

test('faq.html shows the questions of the website support, and its structured data holds the same words', () => {
  const html = read('faq.html');
  // siteSupport.js sends a page with a policy-page-section to the homepage when its address names a policy; this
  // page is not a policy page.
  assert.doesNotMatch(html, /policy-page-section/u);
  const section = html.match(/<section id="faq" class="faq-page">([\s\S]*?)<\/section>/u)[1];
  const shown = [...section.matchAll(/<h2>([^<]*)<\/h2>\s*<p>([^<]*)<\/p>/gu)].map(([, question, answer]) => [decodeEntities(question), decodeEntities(answer)]);
  const expected = faqs(read('siteSupport.js'));
  assert.ok(expected.length >= 5);
  assert.deepEqual(shown, expected);
  const entities = structuredDataOf('faq.html')['@graph'].find((node) => node['@type'] === 'FAQPage').mainEntity;
  assert.deepEqual(entities.map((entity) => [entity.name, entity.acceptedAnswer.text]), expected);
  // The invite question is the one a reader asks first; it names the invite section.
  assert.ok(shown.some(([question, answer]) => question === '如何邀請小吉？' && answer.includes('邀請小吉')));
});

test('the homepage tells a reader without JavaScript where the live numbers are', () => {
  const block = generatedBlocks('index.html').find((entry) => entry.name === 'home-noscript').body;
  assert.match(block, /<noscript>/u);
  assert.ok(block.includes(`${statusApiBase}/api/public/overview`));
  assert.doesNotMatch(block, /\d+\s*(?:個|台|座)/u);
});

test('every page links to the guide, the FAQ and the status page in its navigation', () => {
  for (const page of SITE_PAGES) {
    const nav = read(page.file).match(/<nav id="site-nav"[\s\S]*?<\/nav>/u)[0];
    for (const target of ['guide.html', 'faq.html', 'status.html']) {
      assert.ok(nav.includes(`href="./${target}"`), `${page.file}: the navigation links to ${target}`);
    }
  }
});

test('the public export ships the generator, the generated files and this test', () => {
  const files = buildPublicExportPlan();
  for (const file of [
    'scripts/render-website-seo.js',
    'test/websiteSeo.test.js',
    ...SITE_PAGES.map((page) => `website/${page.file}`),
    ...GENERATED_FILES.map((file) => `website/${file}`),
  ]) {
    assert.ok(files.includes(file), `${file} must be in the public export`);
  }
});
