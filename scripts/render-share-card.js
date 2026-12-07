'use strict';

// Draws website/assets/share-card.jpg, the 1200x630 picture that link previews show (SHARE_IMAGE in
// scripts/render-website-seo.js): the homepage headline in 小吉's handwriting, one still of the farm and the kitchen
// animations, and the character picture. The page below is drawn by Google Chrome without a window and saved as a
// JPEG by ffmpeg, so both have to be installed. It is run by hand when the picture should change; no test or build
// runs it. Only characters the website already uses show in the handwriting (the fonts are subsets of the
// website's text, see scripts/build-site-font.py).
//
//   node scripts/render-share-card.js [--chrome <path to Chrome or Chromium>]

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'website', 'assets', 'share-card.jpg');
const WIDTH = 1200;
const HEIGHT = 630;
// The frame of each README animation that the card shows: the farm has sprouts and a watering can, the kitchen a
// full pot and dishes on the shelf.
const STILL_FRAME = 40;

const FILES = {
  'xiaoji-hand.woff2': 'website/assets/fonts/xiaoji-hand.woff2',
  'xiaoji-hand-more.woff2': 'website/assets/fonts/xiaoji-hand-more.woff2',
  'chiron-goround-tc.woff2': 'website/assets/fonts/chiron-goround-tc.woff2',
  'hero.png': 'website/assets/xiaoji-hero.png',
};
const STILLS = {
  'farm.png': 'docs/images/readme/farm.gif',
  'kitchen.png': 'docs/images/readme/kitchen.gif',
};

// The colours are the day colours of website/styles.css.
const PAGE = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<style>
@font-face { font-family: "Hand"; src: url("./xiaoji-hand.woff2") format("woff2"); font-weight: 100 900; }
@font-face { font-family: "HandMore"; src: url("./xiaoji-hand-more.woff2") format("woff2"); font-weight: 100 900; }
@font-face { font-family: "Round"; src: url("./chiron-goround-tc.woff2") format("woff2"); font-weight: 100 900; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
body {
  position: relative; color: #3a2a35; font-family: "Round", sans-serif;
  background:
    radial-gradient(circle at 12% 18%, rgba(255, 196, 216, 0.75), transparent 42%),
    radial-gradient(circle at 88% 82%, rgba(222, 211, 255, 0.7), transparent 45%),
    radial-gradient(circle at 70% 10%, rgba(255, 215, 186, 0.6), transparent 40%),
    #fff7f2;
}
.dots { position: absolute; inset: 0; opacity: 0.55; background-image: radial-gradient(rgba(160, 100, 120, 0.18) 1.4px, transparent 1.6px); background-size: 26px 26px; }
.copy { position: absolute; left: 72px; top: 0; bottom: 0; width: 600px; display: flex; flex-direction: column; justify-content: center; gap: 20px; }
.pill { align-self: flex-start; display: inline-flex; align-items: center; gap: 12px; padding: 10px 20px 10px 12px; border-radius: 999px; background: rgba(255, 255, 255, 0.78); border: 1px solid rgba(140, 90, 110, 0.18); font-size: 24px; font-weight: 700; color: #6f5867; }
.pill b { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 14px; background: linear-gradient(135deg, #e8789f, #f19a84); color: #fff; font-family: "Hand", "HandMore", "Round", sans-serif; font-size: 26px; }
h1 { font-family: "Hand", "HandMore", "Round", sans-serif; font-weight: 400; font-size: 66px; line-height: 1.12; letter-spacing: 1px; -webkit-text-stroke: 1.2px currentColor; }
h1 span { display: block; white-space: nowrap; }
h1 .accent { color: transparent; background: linear-gradient(105deg, #b8487a, #6b58bf); -webkit-background-clip: text; background-clip: text; -webkit-text-stroke: 0; }
.stills { display: flex; gap: 18px; }
.stills img { width: 190px; height: 127px; object-fit: cover; object-position: center 62%; image-rendering: pixelated; border-radius: 16px; border: 4px solid #fff; box-shadow: 0 10px 24px rgba(150, 90, 100, 0.18); }
.url { font-size: 26px; font-weight: 700; color: #6f5867; letter-spacing: 0.5px; }
.art { position: absolute; right: 64px; top: 50%; width: 470px; height: 470px; transform: translateY(-50%); }
.frame { position: absolute; inset: 0; overflow: hidden; border: 10px solid #fff; border-radius: 46% 54% 48% 52% / 56% 44% 56% 44%; background: #fde3ea; box-shadow: 0 24px 60px rgba(150, 90, 100, 0.22); }
.frame img { width: 100%; height: 100%; object-fit: cover; transform: scale(1.05); }
.spark { position: absolute; font-size: 34px; }
.spark.one { left: -18px; top: 44px; color: #e8789f; }
.spark.two { right: -6px; top: -6px; color: #8c7ad6; }
</style>
</head>
<body>
<div class="dots"></div>
<div class="copy">
  <div class="pill"><b>吉</b>小吉｜Discord 聊天與社群助手</div>
  <h1><span>聊天、互動、遊戲，</span><span class="accent">都交給小吉吧！</span></h1>
  <div class="stills"><img src="./farm.png" alt="" /><img src="./kitchen.png" alt="" /></div>
  <div class="url">xiaoji-zeta.vercel.app</div>
</div>
<div class="art">
  <div class="frame"><img src="./hero.png" alt="" /></div>
  <div class="spark one">✦</div>
  <div class="spark two">♡</div>
</div>
</body>
</html>
`;

function chromePath(argv) {
  const index = argv.indexOf('--chrome');
  if (index >= 0 && argv[index + 1]) return argv[index + 1];
  return process.env.CHROME || 'google-chrome-stable';
}

function run(command, args) {
  execFileSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

function render(argv = process.argv.slice(2)) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-share-card-'));
  try {
    for (const [name, source] of Object.entries(FILES)) fs.copyFileSync(path.join(ROOT, source), path.join(work, name));
    for (const [name, source] of Object.entries(STILLS)) {
      run('ffmpeg', ['-v', 'error', '-y', '-i', path.join(ROOT, source), '-vf', `select=eq(n\\,${STILL_FRAME})`, '-frames:v', '1', path.join(work, name)]);
    }
    const page = path.join(work, 'card.html');
    const shot = path.join(work, 'card.png');
    fs.writeFileSync(page, PAGE);
    // A profile of its own, so a Chrome the user has open is neither touched nor reused.
    run(chromePath(argv), [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      `--user-data-dir=${path.join(work, 'profile')}`, '--force-device-scale-factor=1', `--window-size=${WIDTH},${HEIGHT}`,
      '--virtual-time-budget=3000', `--screenshot=${shot}`, pathToFileURL(page).href,
    ]);
    run('ffmpeg', ['-v', 'error', '-y', '-i', shot, '-q:v', '2', OUT]);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return OUT;
}

if (require.main === module) {
  console.log(`Wrote ${path.relative(ROOT, render())}.`);
}

module.exports = { render, WIDTH, HEIGHT };
