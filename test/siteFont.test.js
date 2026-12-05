'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The website's two fonts are subsets that hold only the characters the website's own files use
// (scripts/build-site-font.py): 昭源環方 for reading and a handwriting, cut from 辰宇落雁體, for 小吉's voice. A
// character a subset lacks still shows, in the next font, so the test asks for the subsets to be rebuilt rather
// than letting a page mix typefaces.
const ROOT = path.join(__dirname, '..');
const FONTS = path.join(ROOT, 'website', 'assets', 'fonts');

// The generated seo-head block (title, description, link preview tags, structured data) is never drawn on the
// page, so the font does not need its characters (scripts/render-website-seo.js writes it).
const SEO_HEAD = /<!-- generated:seo-head:start -->[\s\S]*?<!-- generated:seo-head:end -->/gu;

function websiteText(dir = path.join(ROOT, 'website')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'games' ? [] : websiteText(full);
    return /\.(html|js|css)$/u.test(entry.name) ? [fs.readFileSync(full, 'utf8').replace(SEO_HEAD, '')] : [];
  });
}

test('the website font was built from every character the website uses', () => {
  const covered = new Set(fs.readFileSync(path.join(FONTS, 'xiaoji-hand.chars.txt'), 'utf8'));
  const missing = new Set();
  for (const text of websiteText()) {
    for (const char of text) {
      if (char.codePointAt(0) >= 0x3000 && !covered.has(char)) missing.add(char);
    }
  }
  assert.deepEqual([...missing].join(''), '', 'run python scripts/build-site-font.py (the usage is at the top of the script)');
});

// The handwriting ships as two files (scripts/build-site-font.py). Pages download xiaoji-hand.woff2, which holds
// what 小吉's own voice uses (headings, the speech card, the companion bubble, the brand); xiaoji-hand-more.woff2
// holds the website's other characters and is fetched only when a handwritten element shows one of them. The two
// @font-face rules in styles.css are generated, and unicode-range tells the browser which file has which character.
// The reading font is one file with every character, so its rule has no unicode-range.
function fontFaces(family) {
  const css = fs.readFileSync(path.join(ROOT, 'website', 'styles.css'), 'utf8');
  const block = css.match(/\/\* generated:site-font:start \*\/([\s\S]*?)\/\* generated:site-font:end \*\//u);
  assert.ok(block, 'styles.css keeps the generated:site-font block');
  const faces = [...block[1].matchAll(/@font-face \{([^}]*)\}/gu)].map(([, body]) => {
    const chars = new Set();
    for (const [, first, last] of (body.match(/unicode-range:([^;]*);/u)?.[1] || '').matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gu)) {
      for (let code = parseInt(first, 16); code <= parseInt(last || first, 16); code += 1) chars.add(String.fromCodePoint(code));
    }
    return {
      family: body.match(/font-family: "([^"]+)";/u)[1],
      file: body.match(/url\("\.\/assets\/fonts\/([^"]+)"\) format\("woff2"\)/u)[1],
      weight: body.match(/font-weight: ([^;]+);/u)[1],
      chars,
    };
  });
  assert.deepEqual([...new Set(faces.map((face) => face.family))].sort(), ['Chiron GoRound TC', 'Xiaoji Hand']);
  return faces.filter((face) => face.family === family);
}

const REBUILD = 'run python scripts/build-site-font.py --source <ChenYuluoyan-2.0-Thin.ttf> --reading-source <ChironGoRoundTC[wght].ttf>';
const sorted = (chars) => [...chars].sort().join('');

test('the stylesheet sends each character to the font file that holds it', () => {
  const considered = new Set(fs.readFileSync(path.join(FONTS, 'xiaoji-hand.chars.txt'), 'utf8'));
  const voiceList = new Set(fs.readFileSync(path.join(FONTS, 'xiaoji-hand.voice.txt'), 'utf8'));
  const [voice, more, ...others] = fontFaces('Xiaoji Hand');
  assert.deepEqual(others, []);
  assert.equal(voice.file, 'xiaoji-hand.woff2');
  assert.equal(more.file, 'xiaoji-hand-more.woff2');
  assert.equal(sorted(voice.chars), sorted(voiceList), REBUILD);
  assert.equal(sorted(more.chars), sorted([...considered].filter((char) => !voiceList.has(char))), REBUILD);
});

test('the file every page downloads holds the headlines and the companion lines, and stays small', () => {
  const voiceList = new Set(fs.readFileSync(path.join(FONTS, 'xiaoji-hand.voice.txt'), 'utf8'));
  const missing = new Set();
  for (const text of websiteText()) {
    const spoken = [
      ...[...text.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gu)].map(([, inner]) => inner.replace(/<[^>]*>/gu, '')),
      ...[...text.matchAll(/data-companion="([^"]*)"/gu)].map(([, line]) => line),
    ];
    for (const char of spoken.join('')) {
      if (char.codePointAt(0) >= 0x3000 && !voiceList.has(char)) missing.add(char);
    }
  }
  // A missing character still shows in the handwriting, but the page then downloads the second file as well.
  assert.deepEqual([...missing].join(''), '', REBUILD);
  const size = fs.statSync(path.join(FONTS, 'xiaoji-hand.woff2')).size;
  assert.ok(size < 200 * 1024, `xiaoji-hand.woff2 is ${Math.round(size / 1024)} KB; it only carries what the rules using --font-hand show`);
});

test('the website font ships renamed, with the licence and the original copyright notice', () => {
  for (const file of ['xiaoji-hand.woff2', 'xiaoji-hand-more.woff2']) {
    assert.equal(fs.readFileSync(path.join(FONTS, file)).subarray(0, 4).toString('latin1'), 'wOF2', file);
  }
  const licence = fs.readFileSync(path.join(FONTS, 'OFL.txt'), 'utf8');
  assert.match(licence, /Reserved Font Name "辰宇落雁" and "Chenyuluoyan"/u);
  assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/u);
  const css = fs.readFileSync(path.join(ROOT, 'website', 'styles.css'), 'utf8');
  assert.match(css, /font-family: "Xiaoji Hand";\s*src: url\("\.\/assets\/fonts\/xiaoji-hand\.woff2"\)/u);
  assert.doesNotMatch(css, /font-family:[^;]*(Chenyuluoyan|辰宇落雁)/iu, 'the reserved names stay off the modified font');
});

test('the reading font comes from the website itself, with its licence, and no page loads a font from another host', () => {
  const [reading, ...others] = fontFaces('Chiron GoRound TC');
  assert.deepEqual(others, []);
  assert.equal(reading.file, 'chiron-goround-tc.woff2');
  assert.equal(reading.weight, '400 800', 'one variable file covers every weight the stylesheets ask for');
  assert.equal(reading.chars.size, 0, 'the reading font holds every website character, so no unicode-range');
  assert.equal(fs.readFileSync(path.join(FONTS, reading.file)).subarray(0, 4).toString('latin1'), 'wOF2');
  const licence = fs.readFileSync(path.join(FONTS, 'chiron-goround-tc.OFL.txt'), 'utf8');
  assert.match(licence, /Copyright 2025 The Chiron GoRound TC Project Authors/u);
  assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/u);
  assert.doesNotMatch(licence, /with Reserved Font Name/u, 'a reserved name would mean the subset has to be renamed');
  // Every weight the stylesheets set is inside the range the file covers (the default, 400, included).
  const [lightest, heaviest] = reading.weight.split(' ').map(Number);
  for (const text of websiteText()) {
    assert.doesNotMatch(text, /fonts\.googleapis\.com|fonts\.gstatic\.com/u, 'fonts are served from website/assets/fonts');
    for (const [, weight] of text.matchAll(/font-weight: (\d+);/gu)) {
      if (Number(weight) >= 400) assert.ok(Number(weight) >= lightest && Number(weight) <= heaviest, `font-weight ${weight}`);
    }
  }
});

// The support conversation shows free text: AI answers and what the visitor types. The subsets hold only the
// website's own characters, so in the reading font some characters of a sentence would fall back to another
// typeface. The whole support view therefore uses the visitor's own font; the policy view keeps the reading font.
test('the support conversation reads in the visitor\'s own font, so a sentence never mixes two typefaces', () => {
  const styles = fs.readFileSync(path.join(ROOT, 'website', 'styles.css'), 'utf8');
  const support = fs.readFileSync(path.join(ROOT, 'website', 'support.css'), 'utf8');
  const token = styles.match(/--font-system: ([^;]+);/u)?.[1];
  assert.ok(token, 'styles.css defines --font-system');
  assert.match(token, /^system-ui,/u);
  assert.doesNotMatch(token, /Chiron|Xiaoji/u, 'a subset font in this list would bring the mixing back');
  const rule = support.match(/\.support-dialog:not\(\.is-policy\) \{ font-family: var\(--font-system, ([^;]+)\); \}/u);
  assert.ok(rule, 'support.css sets the font of the support view and leaves the policy view alone');
  assert.equal(rule[1], token, 'the fallback in support.css (for pages without styles.css) is the same list');
});
