'use strict';

// What tells search engines and AI readers what the official website holds:
//
//   - the files robots.txt, sitemap.xml, llms.txt (a short summary with links) and llms-full.txt (the whole public
//     content as plain Markdown),
//   - the generated blocks of the pages: the `seo-head` block of every page (title, description, canonical address,
//     Open Graph, Twitter card and JSON-LD structured data), the question list of faq.html and the note of the
//     homepage for readers without JavaScript.
//
// They are written from the same public sources as the pages, so they cannot drift from them:
//
//   - the public feature catalog and command catalog (through buildGuideModel of render-website-guide.js),
//   - the invite link and its permissions (INVITE of render-website-guide.js, the same one the homepage button uses),
//   - the policy sections of website/policies.html,
//   - the self-help questions of website/siteSupport.js, the same list the website's AI support answers from
//     (scripts/build-support-knowledge.js),
//   - the policy publication contract (website/policyPublication.js).
//
// Nothing that changes between releases is written into these files or blocks: the public version, the number of
// servers and the running status are only named as fields of the public status API, which a reader can fetch. A
// fixed number here would be wrong the day after it is written. No price, rating or version is declared in the
// structured data either.
//
// docs/WEBSITE_ARCHITECTURE.md describes them. `npm run site:render` writes them, `npm run check` refuses a stale
// copy, test/websiteSeo.test.js checks what they say. Edit this script, never the generated parts.

const fs = require('node:fs');
const path = require('node:path');
const {
  INVITE,
  buildGuideModel,
  escapeHtml,
  inviteUrl,
  replaceBlock,
} = require('./render-website-guide');
const { faqs } = require('./build-support-knowledge');
const { publication } = require('../website/policyPublication.js');

const WEBSITE_ROOT = path.resolve(__dirname, '..', 'website');

// The address the official website is published at. Every canonical address, sitemap entry and link in the files
// below is built from this one value, so a custom domain later means changing this line and running site:render.
const SITE_ORIGIN = 'https://xiaoji-zeta.vercel.app';

// The deployed public status Worker, read from the pages (their xiaoji-api-base meta tag) so there is one place
// to change it.
const STATUS_API_PAGE = 'index.html';

const SITE_NAME = '小吉 Discord Bot';
const SITE_NAME_EN = 'Xiaoji';

// The pages of the website, in the order they are listed. `path` is the canonical address under SITE_ORIGIN. `title`
// and `description` are what a search result and a link preview show; no title or description is written in the
// pages themselves. `type` is the schema.org type of the page in its structured data.
const SITE_PAGES = Object.freeze([
  {
    file: 'index.html',
    path: '/',
    label: '首頁',
    title: '小吉 Discord Bot｜繁體中文 AI 聊天、吉幣與遊戲社群助手',
    description: '小吉是繁體中文的 Discord 機器人：AI 聊天、台北時間的每日活動、吉幣、遊戲與社群互動。在官網邀請小吉到你的伺服器，並查看公開功能、指令與即時狀態。',
    type: 'WebPage',
    summary: '小吉的簡介、邀請小吉的按鈕與權限說明、公開版本與目前狀態的即時概況、功能亮點。',
  },
  {
    file: 'guide.html',
    path: '/guide.html',
    label: '功能與指令',
    title: '功能與指令一覽｜小吉 Discord Bot',
    description: '小吉 Discord 機器人的全部公開功能與斜線指令：每項功能的用途、使用方式與限制，可依分類與可用對象搜尋。',
    type: 'WebPage',
    summary: '全部公開功能的用途、使用方式與限制，以及全部公開斜線指令，可依分類與可用對象搜尋。',
  },
  {
    file: 'faq.html',
    path: '/faq.html',
    label: '常見問題',
    title: '常見問題｜小吉 Discord Bot',
    description: '小吉 Discord 機器人的常見問題與簡短答案：邀請、AI 回覆、功能無法使用、個人資料與聯絡方式。',
    type: 'FAQPage',
    summary: '常見問題與簡短答案，內容與官網右下角的自助客服相同。',
  },
  {
    file: 'status.html',
    path: '/status.html',
    label: '即時狀態',
    title: '即時狀態｜小吉 Discord Bot',
    description: '小吉 Discord 機器人的即時服務狀態：整體狀態，以及每項公開功能與公開指令目前是否正常、維護中或異常。',
    type: 'WebPage',
    summary: '整體服務狀態，以及每項公開功能與每個公開斜線指令的即時狀態。',
  },
  {
    file: 'policies.html',
    path: '/policies.html',
    label: '政策與公開資料',
    title: '使用者政策與隱私權政策｜小吉 Discord Bot',
    description: '小吉 Discord 機器人的使用者政策、隱私權政策與公開資料聲明：服務範圍、合理使用、可能處理的資料、記憶與保存，以及聯絡方式。',
    type: 'WebPage',
    summary: '使用者政策、隱私權政策與公開資料聲明，末段有聯絡方式。',
  },
]);

// Pages in website/ that are not pages of the site: 404.html is what the host serves for an address the site does
// not have. They get no canonical address, no sitemap or llms.txt entry and no generated head, and ask search
// engines not to index them.
const UNLISTED_PAGES = Object.freeze(['404.html']);

// The picture shown in link previews: 1200x630, the size link previews show large (twitter:card
// summary_large_image). scripts/render-share-card.js draws it; the width and height are the JPEG's own.
const SHARE_IMAGE = Object.freeze({
  file: 'assets/share-card.jpg',
  width: 1200,
  height: 630,
  card: 'summary_large_image',
  alt: '小吉的連結預覽圖：左邊寫著「聊天、互動、遊戲，都交給小吉吧！」，下面是小吉農場與小吉廚房的像素畫面；右邊是粉紫色背景前微笑揮手的小吉',
});

// Official places outside the website that the files may link to. Anything else is refused by the tests.
const EXTERNAL_LINKS = Object.freeze({
  repository: 'https://github.com/xichengyu810067-lab/xiaoji-formal',
  releases: 'https://github.com/xichengyu810067-lab/xiaoji-formal/releases',
  community: 'https://discord.gg/TqkCx9kYmk',
});

// Crawlers that fetch a page to answer or rank a question: allowed everywhere.
const SEARCH_AND_ANSWER_AGENTS = Object.freeze([
  'Googlebot', 'Bingbot', 'DuckDuckBot', 'Applebot',
  'OAI-SearchBot', 'ChatGPT-User',
  'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Perplexity-User',
]);
// Crawlers that collect pages to train models: the pages are allowed, the character artwork under /assets/ is not.
const TRAINING_AGENTS = Object.freeze(['GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot']);
const TRAINING_DISALLOWED_PATH = '/assets/';

// The ownership check of Google Search Console (HTML tag method, URL-prefix property for SITE_ORIGIN). The value is
// public by design: it only proves who may read the site's search data. It is written into the head of the homepage,
// where Google looks for it; removing it ends the verification. To check the site with Bing Webmaster Tools without
// importing it from Search Console, add its msvalidate.01 value here the same way.
const SITE_VERIFICATION = Object.freeze({
  google: '4H6nx30qoNy4-qsazold7kRq_dJv3YoOsmCUBy-q7SA',
});

const GENERATED_FILES = Object.freeze(['robots.txt', 'sitemap.xml', 'llms.txt', 'llms-full.txt']);

const SUMMARY = '小吉是繁體中文的 Discord 機器人（英文寫作 Xiaoji）：在 Discord 伺服器裡用 @小吉 與斜線指令使用，提供 AI 聊天、台北時間的每日活動、吉幣經濟、遊戲與社群互動。公開網站只顯示去識別化的整體資訊，不公開使用者 ID、伺服器名稱或私密對話。';

function pageUrl(page) {
  return `${SITE_ORIGIN}${page.path}`;
}

function fileUrl(file) {
  return `${SITE_ORIGIN}/${file}`;
}

function readText(websiteRoot, file) {
  return fs.readFileSync(path.join(websiteRoot, file), 'utf8').replace(/\r\n/gu, '\n');
}

function readStatusApiBase(websiteRoot) {
  const match = readText(websiteRoot, STATUS_API_PAGE).match(/<meta name="xiaoji-api-base" content="([^"]+)" \/>/u);
  if (!match) throw new Error(`website/${STATUS_API_PAGE} must declare the public status Worker base (xiaoji-api-base).`);
  return match[1];
}

// A section name such as "某分類（維護者註記）" reads as "某分類": a note in full-width brackets is for maintainers.
function shortName(name) {
  return name.replace(/（[^（）]*）$/u, '');
}

function oneLine(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

const AUDIENCE_TEXT = Object.freeze({ public: '一般成員可用', admin: '需要伺服器管理權限' });

function decodeEntities(text) {
  return text
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function htmlText(fragment) {
  return oneLine(decodeEntities(fragment.replace(/<[^>]+>/gu, '')));
}

// The contact address stays on the policy page and is not repeated in these files: a reader is pointed to the page.
const EMAIL_ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu;
const EMAIL_NOTICE = '政策與公開資料頁最後一段列出的信箱';

function withoutEmailAddresses(text) {
  return text.replace(EMAIL_ADDRESS, EMAIL_NOTICE);
}

// The policy sections of website/policies.html as Markdown lines: each <section> keeps its heading, its sub-headings
// and its paragraphs, in order.
function policySections(websiteRoot) {
  const html = readText(websiteRoot, 'policies.html');
  const lines = [];
  for (const [, id, body] of html.matchAll(/<section id="([^"]+)" class="policy-page-section">([\s\S]*?)<\/section>/gu)) {
    for (const [, tag, inner] of body.matchAll(/<(h2|h3|p|li)[^>]*>([\s\S]*?)<\/\1>/gu)) {
      const text = withoutEmailAddresses(htmlText(inner));
      if (!text) continue;
      if (tag === 'h2') lines.push('', `### ${text}（${fileUrl('policies.html')}#${id}）`);
      else if (tag === 'h3') lines.push('', `#### ${text}`);
      else if (tag === 'li') lines.push(`- ${text}`);
      else lines.push(text);
    }
  }
  if (!lines.length) throw new Error('website/policies.html has no policy sections to read.');
  return lines;
}

// The contact line must stay on the policy page: the files below send readers there for it.
function assertContactLine(websiteRoot) {
  if (!/<p class="policy-contact">[\s\S]*?@[\s\S]*?<\/p>/u.test(readText(websiteRoot, 'policies.html'))) {
    throw new Error('website/policies.html must keep its contact line (policy-contact).');
  }
}

// The invite, as the homepage offers it: the same INVITE (application ID, scopes and permissions) the button of the
// homepage is built from, so the files and the page cannot name different permissions. Without an application ID
// there is no link to give, only the notice that the invite opens soon.
function inviteLines({ detailed = false } = {}) {
  const url = inviteUrl();
  if (!url) return ['- 邀請入口準備中：開放後，官網首頁會出現「邀請小吉」按鈕。'];
  const lines = [
    `- 官網的邀請區塊：${SITE_ORIGIN}/#invite（邀請按鈕、三步說明與權限清單）。`,
    `- Discord 授權連結：${url}（會開啟 Discord 的官方授權頁，需要 Discord 帳號，並在要加入的伺服器有「管理伺服器」權限。）`,
    `- OAuth2 範圍：${INVITE.scopes.join('、')}。`,
    `- 要求的權限共 ${INVITE.permissions.length} 項：${INVITE.permissions.map((permission) => permission.name).join('、')}。不需要「管理員」，也不需要管理成員、身分組、頻道或訊息的權限；授權畫面上可以取消任何一項，少了某一項，用到它的功能就不能用。`,
  ];
  if (detailed) lines.push(...INVITE.permissions.map((permission) => `  - ${permission.name}：${permission.use}`));
  return lines;
}

const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
const APPLICATION_ID = `${SITE_ORIGIN}/#software`;
const ALTERNATE_NAMES = Object.freeze(['小吉', SITE_NAME_EN]);

function shareImageUrl() {
  return fileUrl(SHARE_IMAGE.file);
}

// The JSON-LD (schema.org) of one page. It says what the page is and what the bot is, in the words of the public
// sources; it never declares a version, a price, a rating or a count, which would go stale or be untrue.
function structuredData(page, { model, faqPairs }) {
  const url = pageUrl(page);
  const home = { '@type': 'WebSite', '@id': WEBSITE_ID, url: `${SITE_ORIGIN}/`, name: SITE_NAME };
  const software = { '@type': 'SoftwareApplication', '@id': APPLICATION_ID, name: SITE_NAME };
  const webPage = {
    '@type': page.type,
    '@id': `${url}#webpage`,
    url,
    name: page.title,
    description: page.description,
    inLanguage: 'zh-Hant',
    isPartOf: home,
    about: software,
  };
  const graph = [];
  if (page.file === 'index.html') {
    const install = inviteUrl();
    graph.push(
      { ...home, alternateName: [...ALTERNATE_NAMES], description: SUMMARY, inLanguage: 'zh-Hant' },
      {
        ...software,
        alternateName: [...ALTERNATE_NAMES],
        description: SUMMARY,
        url: `${SITE_ORIGIN}/`,
        applicationCategory: 'CommunicationApplication',
        operatingSystem: 'Discord',
        inLanguage: 'zh-Hant',
        image: shareImageUrl(),
        featureList: model.featureSystems.flatMap((system) => system.features.map((feature) => feature.name)),
        ...(install ? { installUrl: install } : {}),
        softwareHelp: { '@type': 'WebPage', url: pageUrl(SITE_PAGES.find((entry) => entry.file === 'faq.html')) },
        sameAs: [EXTERNAL_LINKS.repository, EXTERNAL_LINKS.community],
      },
    );
  }
  if (page.type === 'FAQPage') {
    webPage.mainEntity = faqPairs.map(([question, answer]) => ({
      '@type': 'Question',
      name: question,
      acceptedAnswer: { '@type': 'Answer', text: answer },
    }));
  }
  if (page.file !== 'index.html') {
    webPage.breadcrumb = { '@id': `${url}#breadcrumb` };
    graph.push(webPage, {
      '@type': 'BreadcrumbList',
      '@id': `${url}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: '首頁', item: `${SITE_ORIGIN}/` },
        { '@type': 'ListItem', position: 2, name: page.label, item: url },
      ],
    });
  } else {
    graph.push(webPage);
  }
  return { '@context': 'https://schema.org', '@graph': graph };
}

// The lines of the seo-head block of one page.
function renderSeoHead(page, context) {
  const url = pageUrl(page);
  // "<" is escaped so that no text can close the script element.
  const json = JSON.stringify(structuredData(page, context), null, 2).replace(/</gu, '\\u003c').split('\n');
  return [
    `<title>${escapeHtml(page.title)}</title>`,
    `<meta name="description" content="${escapeHtml(page.description)}" />`,
    ...(page.file === 'index.html' && SITE_VERIFICATION.google
      ? [`<meta name="google-site-verification" content="${escapeHtml(SITE_VERIFICATION.google)}" />`]
      : []),
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    '<meta property="og:type" content="website" />',
    `<meta property="og:site_name" content="${escapeHtml(SITE_NAME)}" />`,
    '<meta property="og:locale" content="zh_TW" />',
    `<meta property="og:title" content="${escapeHtml(page.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(page.description)}" />`,
    `<meta property="og:url" content="${escapeHtml(url)}" />`,
    `<meta property="og:image" content="${escapeHtml(shareImageUrl())}" />`,
    `<meta property="og:image:width" content="${SHARE_IMAGE.width}" />`,
    `<meta property="og:image:height" content="${SHARE_IMAGE.height}" />`,
    `<meta property="og:image:alt" content="${escapeHtml(SHARE_IMAGE.alt)}" />`,
    `<meta name="twitter:card" content="${SHARE_IMAGE.card}" />`,
    '<script type="application/ld+json">',
    ...json,
    '</script>',
  ];
}

// The questions of faq.html: the self-help questions of the website's support, in the same order and words. The
// page must not use the policy-page-section class: siteSupport.js sends every page that has it back to the homepage
// (the policy page is only the version for browsers without scripts).
function renderFaqList(faqPairs) {
  return faqPairs.flatMap(([question, answer]) => [
    '<div class="faq-item">',
    `  <h2>${escapeHtml(question)}</h2>`,
    `  <p>${escapeHtml(answer)}</p>`,
    '</div>',
  ]);
}

// The live numbers of the homepage need JavaScript; without it the page names where they can be read.
function renderHomeNoscript(statusApiBase) {
  const overview = `${statusApiBase}/api/public/overview`;
  return [
    '<noscript>',
    '  <div class="data-notice">',
    '    <span aria-hidden="true">☁</span>',
    `    <p><strong>這裡的數字需要 JavaScript 才會顯示</strong><br />目前版本、使用小吉的伺服器數與運作狀態請直接讀公開概況（JSON）：<a href="${escapeHtml(overview)}">${escapeHtml(overview)}</a></p>`,
    '  </div>',
    '</noscript>',
  ];
}

function renderRobots() {
  const group = (agents, rules) => [...agents.map((agent) => `User-agent: ${agent}`), ...rules, ''];
  return [
    '# robots.txt of the Xiaoji official website. Generated by scripts/render-website-seo.js; do not edit by hand.',
    '# Every public page may be read by search engines and AI assistants. The character artwork under /assets/ is',
    `# kept away from the crawlers that collect pages to train models (${TRAINING_AGENTS.join(', ')}).`,
    '',
    ...group(['*'], ['Allow: /']),
    '# Search engines and AI assistants that fetch a page to answer or rank a question.',
    ...group(SEARCH_AND_ANSWER_AGENTS, ['Allow: /']),
    '# Crawlers that collect pages to train models.',
    ...group(TRAINING_AGENTS, ['Allow: /', `Disallow: ${TRAINING_DISALLOWED_PATH}`]),
    `Sitemap: ${fileUrl('sitemap.xml')}`,
    '',
  ].join('\n');
}

function renderSitemap() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...SITE_PAGES.map((page) => `  <url><loc>${pageUrl(page)}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');
}

// The facts an AI reader may quote. None of them changes between releases.
function factLines(statusApiBase) {
  return [
    `- 名稱：小吉（${SITE_NAME_EN}）。與籤詩的「小吉」同名但無關，請稱作「${SITE_NAME}」。`,
    '- 類型：Discord 機器人。在已加入小吉的 Discord 伺服器裡 @小吉 聊天，或輸入斜線指令使用；官網提供功能說明、即時狀態與政策，新的遊戲一律在 Discord 內開局。',
    '- 語言與時區：繁體中文；每日活動與簽到以台北時間（Asia/Taipei）計算。',
    '- 隱私：公開畫面只顯示功能與整體服務狀態，不公開使用者 ID、伺服器名稱或私密對話；資料如何處理見政策與公開資料頁。',
    '- 可用性限制：部分功能須在 Discord 伺服器內使用，並受該伺服器設定、Discord 權限與服務狀態影響；AI 回覆可能受服務狀態、速率或額度限制。',
    `- 目前版本、使用小吉的伺服器數與運作狀態會隨時變動，不寫在這個檔案裡。請讀即時的公開概況 API：${statusApiBase}/api/public/overview（JSON：bot.version 是公開版本、bot.status 是 operational、degraded 或 outage、guilds.adoptedCount 是伺服器數）。資料超過 2 分鐘沒更新時，伺服器數會是 null、狀態會是 degraded，表示「目前無法確認」，不是 0。`,
  ];
}

function renderLlmsTxt({ websiteRoot = WEBSITE_ROOT } = {}) {
  const statusApiBase = readStatusApiBase(websiteRoot);
  const model = buildGuideModel();
  return [
    `# ${SITE_NAME}（${SITE_NAME_EN}）`,
    '',
    `> ${SUMMARY}`,
    '',
    '## 重點事實',
    '',
    ...factLines(statusApiBase),
    '',
    '## 邀請小吉',
    '',
    ...inviteLines(),
    '',
    '## 官網頁面',
    '',
    ...SITE_PAGES.map((page) => `- [${page.label}](${pageUrl(page)})：${page.summary}`),
    `- [完整內容（Markdown）](${fileUrl('llms-full.txt')})：所有公開功能、指令、常見問題與政策全文，內容與官網頁面相同。`,
    '',
    '## 功能分類',
    '',
    ...model.featureSystems.map((system) => `- ${shortName(system.name)}：${system.features.map((feature) => feature.name).join('、')}`),
    '',
    '## 即時資料（公開 API）',
    '',
    `- [公開概況](${statusApiBase}/api/public/overview)：版本、使用小吉的伺服器數、整體狀態（JSON）。`,
    `- [公開狀態](${statusApiBase}/api/public/status)：每項公開功能與公開指令的狀態（JSON）。`,
    '',
    '## 原始碼、版本與社群',
    '',
    `- [公開版本資訊](${EXTERNAL_LINKS.releases})：每個正式版本的更新內容。`,
    `- [公開原始碼](${EXTERNAL_LINKS.repository})：小吉公開核心的原始碼與說明文件。`,
    `- [官方 Discord 社群](${EXTERNAL_LINKS.community})：公告與使用上的協助。`,
    '',
    '## 聯絡與客服',
    '',
    `- 聯絡方式在 [政策與公開資料](${fileUrl('policies.html')}) 的最後一段；官網右下角的自助客服可回答功能與政策問題。`,
    '',
  ].join('\n');
}

function renderLlmsFull({ websiteRoot = WEBSITE_ROOT } = {}) {
  assertContactLine(websiteRoot);
  const statusApiBase = readStatusApiBase(websiteRoot);
  const siteSupport = readText(websiteRoot, 'siteSupport.js');
  const model = buildGuideModel();
  const lines = [
    `# ${SITE_NAME}（${SITE_NAME_EN}）：完整內容`,
    '',
    `> ${SUMMARY}`,
    '',
    `這份檔案收錄官網的全部公開內容：功能、指令、常見問題與政策。內容與官網的各頁相同，由同一份公開功能清冊、指令目錄、政策頁與常見問題產生。官網：${SITE_ORIGIN}/。較短的摘要見 ${fileUrl('llms.txt')}。`,
    '',
    '## 重點事實',
    '',
    ...factLines(statusApiBase),
    '',
    '## 邀請小吉',
    '',
    ...inviteLines({ detailed: true }),
    '',
    '## 功能',
    '',
    '每項功能列出用途、使用方式與使用限制。「對象」說明誰可以用。',
  ];
  for (const system of model.featureSystems) {
    lines.push('', `### ${shortName(system.name)}`);
    for (const feature of system.features) {
      const audience = feature.audiences.map((entry) => AUDIENCE_TEXT[entry]).join('、');
      lines.push(
        '',
        `#### ${feature.name}`,
        `- 用途：${oneLine(feature.purpose)}`,
        `- 使用方式：${oneLine(feature.howTo)}`,
        `- 使用限制：${oneLine(feature.limitation)}`,
        `- 對象：${audience}`,
      );
    }
  }
  lines.push('', '## 斜線指令', '', '與 Discord 裡 /help 列出的公開指令相同；擁有者專用的指令不在其中。');
  for (const group of model.commandGroups) {
    lines.push('', `### ${group.title}`, '');
    for (const entry of group.entries) {
      lines.push(`- \`${entry.usage}\`：${oneLine(entry.text)}（${AUDIENCE_TEXT[entry.audience]}）`);
    }
  }
  lines.push('', '## 常見問題');
  for (const [question, answer] of faqs(siteSupport)) lines.push('', `### ${question}`, oneLine(answer));
  lines.push(
    '',
    '## 使用者政策、隱私權政策與公開資料聲明',
    '',
    publication.displayText,
    '',
    `全文頁面：${fileUrl('policies.html')}。以下為該頁的內容。`,
    ...policySections(websiteRoot),
    '',
    '## 聯絡與客服',
    '',
    `聯絡方式與來信主旨寫在政策與公開資料頁的最後一段：${fileUrl('policies.html')}。官網右下角的自助客服可回答功能與政策問題。`,
    '',
    `官方 Discord 社群：${EXTERNAL_LINKS.community}`,
    '',
  );
  return lines.join('\n');
}

// The generated files as they should read.
function renderSeoFiles({ websiteRoot = WEBSITE_ROOT } = {}) {
  return {
    'robots.txt': renderRobots(),
    'sitemap.xml': renderSitemap(),
    'llms.txt': renderLlmsTxt({ websiteRoot }),
    'llms-full.txt': renderLlmsFull({ websiteRoot }),
  };
}

// The pages with their generated blocks filled in: seo-head on every page, faq-list on faq.html and home-noscript on
// the homepage. A page that does not exist is left out here and reported by findWebsiteSeoIssues.
function renderSeoPages({ websiteRoot = WEBSITE_ROOT } = {}) {
  const context = {
    model: buildGuideModel(),
    faqPairs: faqs(readText(websiteRoot, 'siteSupport.js')),
    statusApiBase: readStatusApiBase(websiteRoot),
  };
  return SITE_PAGES
    .filter((page) => fs.existsSync(path.join(websiteRoot, page.file)))
    .map((page) => {
      const current = fs.readFileSync(path.join(websiteRoot, page.file), 'utf8');
      let rendered = replaceBlock(current.replace(/\r\n/gu, '\n'), 'seo-head', renderSeoHead(page, context), page.file);
      if (page.file === 'index.html') rendered = replaceBlock(rendered, 'home-noscript', renderHomeNoscript(context.statusApiBase), page.file);
      if (page.file === 'faq.html') rendered = replaceBlock(rendered, 'faq-list', renderFaqList(context.faqPairs), page.file);
      return { file: page.file, current, rendered };
    });
}

// What is wrong with the files and pages on disk: a missing or out-of-date copy.
function findWebsiteSeoIssues({ websiteRoot = WEBSITE_ROOT } = {}) {
  const issues = [];
  try {
    for (const [file, expected] of Object.entries(renderSeoFiles({ websiteRoot }))) {
      const target = path.join(websiteRoot, file);
      if (!fs.existsSync(target)) {
        issues.push(`website/${file} is missing; run npm run site:render.`);
      } else if (fs.readFileSync(target, 'utf8').replace(/\r\n/gu, '\n') !== expected) {
        issues.push(`website/${file} is out of date with the public sources; run npm run site:render.`);
      }
    }
    for (const page of SITE_PAGES) {
      if (!fs.existsSync(path.join(websiteRoot, page.file))) issues.push(`website/${page.file} is missing.`);
    }
    for (const page of renderSeoPages({ websiteRoot })) {
      if (page.current.replace(/\r\n/gu, '\n') !== page.rendered) {
        issues.push(`website/${page.file} is out of date with the public sources; run npm run site:render.`);
      }
    }
  } catch (error) {
    issues.push(error.message);
  }
  return issues;
}

function synchronizeWebsiteSeo({ websiteRoot = WEBSITE_ROOT } = {}) {
  for (const [file, content] of Object.entries(renderSeoFiles({ websiteRoot }))) {
    fs.writeFileSync(path.join(websiteRoot, file), content, 'utf8');
    console.log(`Wrote website/${file} (${content.length} characters).`);
  }
  for (const page of renderSeoPages({ websiteRoot })) {
    if (page.current.replace(/\r\n/gu, '\n') === page.rendered) continue;
    fs.writeFileSync(path.join(websiteRoot, page.file), page.rendered, 'utf8');
    console.log(`Rendered website/${page.file} (title, description, structured data${page.file === 'faq.html' ? ', questions' : ''}).`);
  }
}

if (require.main === module) synchronizeWebsiteSeo();

module.exports = {
  EXTERNAL_LINKS,
  GENERATED_FILES,
  SEARCH_AND_ANSWER_AGENTS,
  SHARE_IMAGE,
  SITE_NAME,
  SITE_VERIFICATION,
  SITE_ORIGIN,
  SITE_PAGES,
  TRAINING_AGENTS,
  TRAINING_DISALLOWED_PATH,
  UNLISTED_PAGES,
  findWebsiteSeoIssues,
  pageUrl,
  readStatusApiBase,
  renderLlmsFull,
  renderLlmsTxt,
  renderRobots,
  renderSeoFiles,
  renderSeoPages,
  renderSitemap,
  shareImageUrl,
  synchronizeWebsiteSeo,
};
