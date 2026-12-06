const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PUBLIC_FEATURE_CATALOG, createStatusLoader } = require('../src/platform/catalogs/statusData');
const { PUBLIC_SYSTEM_CATALOG } = require('../src/platform/catalogs/publicFeatureCatalog');

test('official pages link to the public release and retain the feature list', () => {
  const homepage = fs.readFileSync(path.join(__dirname, '../website/index.html'), 'utf8');
  const statusPage = fs.readFileSync(path.join(__dirname, '../website/status.html'), 'utf8');
  assert.match(homepage, /https:\/\/github\.com\/xichengyu810067-lab\/xiaoji-formal\/releases/);
  assert.match(homepage, /data-metric="version"/);
  assert.match(homepage, /data-metric="guilds"/);
  assert.match(statusPage, /逐項即時狀態/);
  assert.ok(PUBLIC_FEATURE_CATALOG.some((item) => item.key === 'sudoku'));
  assert.deepEqual(PUBLIC_FEATURE_CATALOG.find((item) => item.key === 'welcome'), {
    key: 'welcome', name: '新人歡迎', category: '社群服務',
  });
  assert.ok(PUBLIC_SYSTEM_CATALOG.some((system) =>
    system.features.some((feature) => feature.name === '文字接龍')));
});

test('unavailable status reports an unknown result without hiding the public catalog', async () => {
  let result = '讀取中';
  const loader = createStatusLoader({ fetchImpl: async () => ({ ok: false }),
    urlProvider: () => '/public/status',
    renderSuccess: () => { result = '正常'; },
    renderFailure: () => { result = '狀態未知'; },
    setLoading: () => {},
    setTimeoutImpl: () => 1, clearTimeoutImpl: () => {},
  });
  assert.deepEqual(await loader.refresh(), { ok: false });
  assert.equal(result, '狀態未知');
  assert.ok(PUBLIC_FEATURE_CATALOG.length > 0);
});

const websiteRoot = path.join(__dirname, '../website');
const websitePages = fs.readdirSync(websiteRoot).filter((file) => file.endsWith('.html'));

test('pages load every picture from the website itself', () => {
  for (const file of websitePages) {
    const html = fs.readFileSync(path.join(websiteRoot, file), 'utf8');
    assert.doesNotMatch(html, /<img\b[^>]*\bsrc="(?:https?:)?\/\//u, `${file} loads a picture from another host`);
  }
  for (const file of fs.readdirSync(websiteRoot).filter((name) => name.endsWith('.css') || name.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(websiteRoot, file), 'utf8');
    assert.doesNotMatch(text, /url\(\s*["']?(?:https?:)?\/\//u, `${file} loads a picture from another host`);
    assert.doesNotMatch(text, /\.src\s*=\s*["'`]https?:\/\//u, `${file} loads a picture from another host`);
  }
});

test('the footer icons are the website files and the e-mail icon opens any mail app', () => {
  const footers = websitePages
    .map((file) => [file, fs.readFileSync(path.join(websiteRoot, file), 'utf8').match(/<div class="support-footer-links[^"]*">([\s\S]*?)<\/div>/u)?.[1]])
    .filter(([, footer]) => footer?.includes('footer-icon-button'));
  assert.deepEqual(footers.map(([file]) => file).sort(), ['faq.html', 'guide.html', 'index.html', 'policies.html', 'status.html']);
  for (const [file, footer] of footers) {
    const icons = [...footer.matchAll(/<a class="footer-icon-button" href="([^"]+)"[^>]*\baria-label="([^"]+)"[^>]*><img src="([^"]+)"/gu)]
      .map(([, href, label, src]) => ({ href, label, src }));
    assert.deepEqual(icons.map(({ src }) => src), ['/assets/icons/discord.svg', '/assets/icons/mail.svg'], file);
    assert.match(icons[0].href, /^https:\/\/discord\.gg\//u, file);
    assert.match(icons[1].href, /^mailto:[^?]+@[^?]+\?subject=/u, file);
    for (const { src } of icons) assert.ok(fs.existsSync(path.join(websiteRoot, src)), `${file}: ${src}`);
  }
  for (const icon of ['discord.svg', 'mail.svg']) {
    const svg = fs.readFileSync(path.join(websiteRoot, 'assets/icons', icon), 'utf8');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[\d. ]+"/u, icon);
    assert.doesNotMatch(svg, /<script|\bon[a-z]+=|href=/iu, icon);
  }
});

test('the homepage headline breaks only between its phrases', () => {
  const homepage = fs.readFileSync(path.join(websiteRoot, 'index.html'), 'utf8');
  const headline = homepage.match(/<h1>([\s\S]*?)<\/h1>/u)[1];
  const firstLine = headline.split('<br />')[0];
  assert.deepEqual([...firstLine.matchAll(/<span class="hero-phrase">([^<]+)<\/span>/gu)].map(([, phrase]) => phrase), ['聊天、', '互動、', '遊戲，']);
  assert.equal(firstLine.replace(/<[^>]+>/gu, '').trim(), '聊天、互動、遊戲，');
  const styles = fs.readFileSync(path.join(websiteRoot, 'styles.css'), 'utf8');
  assert.match(styles, /\.hero-phrase \{ white-space: nowrap; \}/u);
  assert.match(styles, /\.hero-copy \{ container-type: inline-size; \}/u);
});
