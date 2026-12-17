# 官網架構與維護說明

這份文件寫給之後維護小吉官網的人與 AI：只要讀這份文件，就知道每一頁有哪些區塊、顏色與動畫從哪裡來、要改什麼該動哪個檔案，不需要先截圖才看得懂網站。改了網站結構、配色或互動，就同步改這份文件；`test/websiteArchitecture.test.js` 會比對本文件的區塊表與配色表和實際檔案，不一致時測試失敗。

## 1. 定位

- 對象：已經在 Discord 伺服器裡遇到小吉的成員，想知道「小吉能做什麼、怎麼用」；其次是第一次聽說小吉的訪客。
- 風格：可愛的角色介紹頁。小吉是溫柔、細心、有原則的聊天夥伴，畫面以粉色、薰衣草紫、蜜桃與薄荷綠為主，圓角、柔和陰影、少量會動的小細節。
- 原則：公開網站只放公開功能與整體狀態，不放使用者 ID、伺服器名稱或私密對話；不寫私有擴充的指令名稱、私有伺服器 ID 或私有模組路徑（見 `docs/EXTENSION_CONTRACT.md`）。資料拿不到時如實顯示「未知」，不用猜的數字代替。

## 2. 檔案地圖

| 檔案 | 用途 |
|---|---|
| `website/index.html` | 首頁：角色介紹、邀請小吉（按鈕、三步說明與權限，邀請連結由程式寫入）、即時概況、關於小吉、功能亮點（由清冊產生）、Discord 裡的實際畫面。 |
| `website/guide.html` | 功能與指令頁：所有公開功能與指令，可搜尋、依分類與可用對象篩選。清單由程式寫入。 |
| `website/faq.html` | 常見問題頁：與官網右下角的自助客服同一份問題與答案，由程式事先寫在 HTML 裡，沒有 JavaScript 也能讀。 |
| `website/status.html` | 即時狀態頁：整體服務狀態，以及每項公開功能、每個公開斜線指令與子指令的即時狀態；功能說明連到功能與指令頁。 |
| `website/policies.html` | 使用者政策、隱私權政策與公開資料聲明。內容與 `website/siteSupport.js` 的政策文字必須一致（`test/policyPublication.test.js`）。 |
| `website/404.html` | 網址不存在時顯示的頁面：主機對不存在的網址回 404 並送出這一頁。頁內的位址一律以 `/` 開頭（任何深度的網址都能用）；它不是網站的頁面，沒有 canonical、不進網站地圖，並要求搜尋引擎不要收錄（`scripts/render-website-seo.js` 的 `UNLISTED_PAGES`）。 |
| `website/favicon.ico`、`website/assets/icon-192.png`、`website/assets/apple-touch-icon.png` | 網站圖示：從 `website/assets/xiaoji-hero.png` 裁出臉部（620×620，左上角在 317,80）再縮小成 16／32／48、192 與 180 像素。右下角客服按鈕的頭像也用 192 像素那一張（每一頁都會載入，所以不用 1.5 MB 的主圖）。換插畫時要重做。 |
| `website/assets/xiaoji-hero.webp`、`website/assets/xiaoji-hero-smile.webp` | 首頁頭像的底圖與笑臉圖層實際載入的檔案：從同名 PNG 縮成 1024×1024 的 WebP（品質 80），各約 45–50 KB；PNG 留著當母版，換插畫時從 PNG 重做（第 6 節「頭像圖層」）。 |
| `website/assets/screens/` | 首頁「實際畫面」的五張圖，全部是 WebP，從 `docs/images/` 的公開截圖與 README 動畫轉來（成員名稱在原圖裡就已遮掉），做法見第 9 節。 |
| `website/assets/share-card.jpg` | 連結預覽圖（1200×630），由 `scripts/render-share-card.js` 畫出（第 11 節）。 |
| `website/assets/icons/discord.svg`、`website/assets/icons/mail.svg` | 頁尾的兩個圖示，由網站自己提供，頁面不向其他主機載入圖片（`test/websitePublicSmoke.test.js` 會檢查）。Discord 那張是 Discord 官方標誌（2026-12-06 從 Discord 官網的 CDN 下載整條字樣，只留左邊的頭像圖形，改成官方藍紫 `#5865F2`）；信封是自己畫的，玫瑰色 `#c9578a`。兩個顏色在亮色與暗色背景上的對比都在 3:1 以上。信封連到 `mailto:`（主旨「小吉服務詢問」），用訪客自己的信箱程式寄信；客服視窗裡的「用 Gmail 聯繫」照舊。 |
| `website/vercel.json` | 主機的設定（Vercel 專案的 Root Directory 是 `website`，所以這個檔案放在這裡）：每個回應加上 `X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`、`Permissions-Policy`；`/assets/` 的圖片與 `favicon.ico` 快取一天。字型不設快取：它是依網站文字做的子集，檔名不變但內容會變，舊檔會讓新字掉回備用字型。 |
| `website/styles.css` | 所有頁面共用的設計變數、頁首、按鈕、首頁區塊、動畫。 |
| `website/guide.css` | 功能與指令頁專用樣式。 |
| `website/status.css` | 狀態頁專用樣式。 |
| `website/support.css` | 自助客服彈窗、小吉陪伴泡泡、政策區塊、頁尾連結。遊戲頁也會載入它。 |
| `website/theme.js` | 白天／夜晚配色。放在 `<head>`、不加 `defer`，在畫面繪製前決定配色，避免閃爍。 |
| `website/siteChrome.js` | 共用互動：選單按鈕、配色切換、頁首捲動變化、目前區塊、背景色調、陪伴泡泡台詞、淡入。要在 `siteSupport.js` 之後載入。 |
| `website/siteSupport.js` | 自助客服、政策彈窗、右下角的小吉陪伴按鈕與泡泡（`say()`）。 |
| `website/app.js` | 首頁專用：即時概況資料、頭像互動、在寬螢幕自動展開「實際畫面」。把同一份概況交給 `guildWall.js`。 |
| `website/guildWall.js` | 首頁「使用小吉的伺服器」下方的格子牆、里程碑、階梯累計圖與時光回放（第 12 節）。純前端，不加函式庫；邏輯與畫面分開，`test/guildWall.test.js` 直接測。要在 `app.js` 之前載入。 |
| `website/guildWall.css` | 格子牆與時光回放的樣式，顏色只讀 `styles.css` 的 `--wall-*` 變數；兩個動畫只在 `prefers-reduced-motion: no-preference` 裡。 |
| `website/guideSearch.js` | 功能與指令頁的搜尋與篩選；只負責隱藏不符合的項目。 |
| `website/status.js` | 狀態頁的即時資料讀取與顯示。 |
| `website/statusHealthCheck.js` | 上次版本的離線健檢結果（由 `scripts/build-status-health-check.js` 產生，不要手動編輯）；狀態頁完全拿不到即時指令狀態時才在指令旁顯示。 |
| `website/commandCatalog.js`、`website/gameCatalog.js`、`website/publicFeatureCatalog.js`、`website/statusData.js` | 公開目錄的複本，由 `npm run site:render` 從 `src/platform/catalogs/` 逐位元組複製，不要手動編輯；`npm run check` 與 `test/websiteCatalogCopies.test.js` 會擋下過期的複本。 |
| `src/platform/catalogs/publicFeatureCatalog.js` | 公開功能清冊（系統 → 功能的用途、使用方式、使用限制）。功能說明的唯一來源。 |
| `src/platform/catalogs/commandCatalog.js` | 公開指令目錄。指令清單的唯一來源，`/help` 與 `docs/COMMANDS.md` 也用它。 |
| `src/platform/catalogs/statusData.js`、`src/platform/catalogs/gameCatalog.js` | 狀態頁的功能卡清單與遊戲目錄。 |
| `scripts/render-website-guide.js` | 把目錄複製到 `website/`，再把清冊與指令目錄寫進 `website/guide.html`、`website/index.html` 與 `website/status.html` 的產生區塊。 |
| `scripts/render-website-seo.js` | 產生 `website/robots.txt`、`website/sitemap.xml`、`website/llms.txt`、`website/llms-full.txt`，並寫入每一頁 `<head>` 的產生區塊（標題、描述、canonical、連結預覽、結構化資料）、`faq.html` 的問題與首頁沒有 JavaScript 時的說明：給搜尋引擎與 AI 讀的內容（第 11 節）。 |
| `website/robots.txt`、`website/sitemap.xml`、`website/llms.txt`、`website/llms-full.txt` | 由上一列的腳本產生，不要手動編輯；`npm run check` 會比對。 |
| `scripts/render-share-card.js` | 畫連結預覽圖 `website/assets/share-card.jpg`：用無視窗的 Google Chrome 截一張 1200×630 的頁面（首頁大標、農場與廚房動畫各一格、角色圖），再用 ffmpeg 存成 JPEG。要換預覽圖時手動執行，沒有測試或建置會跑它。 |

## 3. 頁面與區塊

每一頁的 `<section id>` 依序列在下表。「底色」是該區塊捲到畫面中間時，背景要換成的色調（`data-scene`，見第 5 節）；「—」表示不換。「陪伴台詞」是 `data-companion`，捲到該區塊時右下角的小吉會說這句話。

### `website/index.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `top` | pink | 標語、按鈕（第一顆是「邀請小吉」）、可互動的小吉頭像與對話卡 | — |
| `invite` | peach | 邀請小吉：三步說明（按「邀請小吉」→ 選伺服器並授權 → 回 Discord 設定歡迎訊息）、邀請按鈕、小吉要的八項權限（收合）；沒有設定應用程式 ID 時改顯示「邀請入口準備中」，不放任何邀請連結 | 三步就能把小吉請進你的伺服器！ |
| `live-overview` | mint | 公開功能、公開版本、使用小吉的伺服器數、目前狀態四張卡（`app.js` 讀 `/api/public/overview`；伺服器數只顯示數字，讀不到或不是整數時顯示「—」，概況回報數字是 `null` 時顯示「暫時無法確認」），卡片下方是格子牆與時光回放（`guildWall.js`，第 12 節） | 這裡看得到小吉今天的狀態！ |
| `about` | lavender | 小吉檔案卡與三張價值卡 | 想多認識小吉一點嗎？嘿嘿 |
| `features` | peach | 搜尋框（送出到 `guide.html?q=`）、功能亮點卡（產生區塊 `home-highlights`） | 想找特定功能？用搜尋框問小吉～ |
| `screens` | mint | 實際畫面：農場與廚房的像素動畫、海龜湯、遊戲目錄、六角星跳棋五張圖，包在 `<details>` 裡。寬度 620px 以下預設收起，按「看實際畫面（5 張）」才展開；圖片都是 `loading="lazy"`，收起時一張都不下載。較寬的螢幕由 `app.js` 自動展開並藏起按鈕；沒有 JavaScript 時一律收起（2026-12-06 使用者決定） | 小吉在 Discord 裡就是這樣陪大家的！ |

### `website/guide.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `guide-top` | pink | 標題、搜尋表單（產生區塊 `guide-filters`） | 輸入關鍵字，小吉幫你找！ |
| `guide-features` | lavender | 功能清單，依系統分組（產生區塊 `guide-features`） | 點一下功能名稱，就能看怎麼用喔 |
| `guide-commands` | mint | 指令清單，依 `/help` 的分組（產生區塊 `guide-commands`） | 斜線指令在 Discord 輸入 / 就會跳出來～ |

### `website/faq.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `faq` | — | 常見問題：每題一個標題與答案（產生區塊 `faq-list`），題目與答案同官網客服的 `FAQS` | — |

### `website/status.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `status-top` | mint | 標題與整體服務卡（`status.js` 讀 `/api/public/status`） | 小吉會如實回報狀態，不會亂猜喔 |
| `status-summary` | lavender | 正常、維護中、異常的項目數（功能＋指令，不含子指令） | — |
| `status-unavailable` | — | 狀態資料拿不到時才顯示的說明 | — |
| `status-items` | pink | 逐項即時狀態：搜尋、只看維護中與異常、功能（產生區塊 `status-features`）與斜線指令（產生區塊 `status-commands`），依分類收合，有狀況的分類自動展開 | 有狀況的分類會自己打開，小吉不藏起來～ |
| `status-guide` | peach | 公開功能清冊的入口，連到功能與指令頁 | 想知道功能怎麼用？到功能與指令頁找找～ |

### `website/policies.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `terms` | — | 使用者政策 | — |
| `privacy` | — | 隱私權政策 | — |
| `public-data` | — | 公開資料聲明 | — |

網址帶著政策代號時（例如 `/policies.html#privacy`），`siteSupport.js` 會把讀者帶到首頁並打開該政策的彈窗；不帶代號時留在這一頁，三份政策與最後一段的聯絡方式都讀得到（常見問題、網站地圖與 `llms.txt` 指向的就是這一頁）。

### `website/404.html`

| 區塊 id | 底色 | 內容 | 陪伴台詞 |
|---|---|---|---|
| `not-found` | — | 回到官網、功能與指令、常見問題、狀態頁四個連結 | 這裡沒有東西，小吉陪你回官網～ |

每一頁的頁首結構相同：品牌（`.brand`）、主要導覽（`nav#site-nav[data-nav]`，目前頁面的連結加 `aria-current="page"`）、配色切換鈕（`[data-theme-toggle]`）與手機選單鈕（`[data-nav-toggle]`）。

## 4. 由程式產生的區塊

HTML 裡夾在 `<!-- generated:名稱:start -->` 與 `<!-- generated:名稱:end -->` 之間的內容由程式寫入，不要手動編輯。下表前九列由 `scripts/render-website-guide.js` 寫入，後面的 `seo-head`、`faq-list`、`home-noscript` 由 `scripts/render-website-seo.js` 寫入：

| 產生區塊 | 頁面 | 來源 |
|---|---|---|
| `guide-filters` | `website/guide.html` | 清冊的系統名稱（分類）與固定的可用對象（一般成員、需管理權限） |
| `guide-features` | `website/guide.html` | `src/platform/catalogs/publicFeatureCatalog.js` 的每一項功能 |
| `guide-commands` | `website/guide.html` | `src/commands/help.js` 的 `buildHelpSections()`，與 Discord 的 `/help` 相同；擁有者專用的指令與子指令不會出現 |
| `status-features` | `website/status.html` | `src/platform/catalogs/statusData.js` 的 `PUBLIC_FEATURE_CATALOG`，依分類分組 |
| `status-commands` | `website/status.html` | `src/platform/publicCommandStatus.js` 的 `listPublicCommands()`（`src/platform/catalogs/commandCatalog.js` 的公開指令與子指令，不含擁有者專用），依 `/help` 分組 |
| `home-highlights` | `website/index.html` | 腳本裡的 `HOMEPAGE_HIGHLIGHTS`（挑哪些系統、圖示、一句介紹）＋該系統在清冊裡的全部功能名稱 |
| `invite-hero` | `website/index.html` | 腳本裡的 `INVITE`：標語區的「邀請小吉」按鈕（沒有應用程式 ID 時只捲到邀請區塊） |
| `invite-action` | `website/index.html` | 腳本裡的 `INVITE`：邀請區塊的按鈕與提醒（沒有應用程式 ID 時改顯示「邀請入口準備中」） |
| `invite-permissions` | `website/index.html` | 腳本裡的 `INVITE.permissions`：小吉要的權限清單與「不需要管理員」的說明 |
| `seo-head` | `website/index.html` | `scripts/render-website-seo.js` 的 `SITE_PAGES`（標題、描述、類型）、`SITE_ORIGIN`、`SHARE_IMAGE`：`<title>`、description、canonical、Open Graph、Twitter 卡片與 JSON-LD 結構化資料 |
| `seo-head` | `website/guide.html` | 同上 |
| `seo-head` | `website/faq.html` | 同上；結構化資料另有 FAQPage（題目與答案同頁面上看得到的那一份） |
| `seo-head` | `website/status.html` | 同上 |
| `seo-head` | `website/policies.html` | 同上 |
| `faq-list` | `website/faq.html` | `website/siteSupport.js` 的 `FAQS`（自助客服的題目與答案，與 `llms-full.txt` 同一份） |
| `home-noscript` | `website/index.html` | 沒有 JavaScript 時顯示的說明：即時數字要讀公開概況 API（網址讀自頁面的 `xiaoji-api-base`） |

修改清冊、指令目錄或首頁亮點設定後，執行 `npm run site:render`。`npm run check` 會比對頁面與產生結果，沒有重新產生時會失敗。

分類與可用對象的判斷方式：

- 功能的分類就是它所在的系統。
- 指令的分類是「哪些功能的使用方式提到它」；沒有功能提到的指令，先看 `UNMENTIONED_COMMAND_CATEGORY`，再依 `/help` 分組套用 `GROUP_FALLBACK_CATEGORY`。這兩張表的值必須是清冊裡的系統名稱。
- 功能的可用對象由它提到的指令決定：提到某個子指令就用那個子指令的對象；只提到指令名稱時，只要指令有一般成員能用的部分就算一般成員；完全沒提到指令（例如「@小吉」）算一般成員。

## 5. 配色

兩套配色共用同一組設計變數，元件只讀變數、不寫死顏色：

- 白天「草莓牛奶」：奶油白底、草莓粉、蜜桃點綴。
- 夜晚「晚安小夜燈」：暖梅子色深底、粉色字、暖燈黃按鈕。

`website/theme.js` 決定使用哪一套，寫在 `<html data-theme="day|night">`：

- 預設跟著台北時間：08:00–17:59 白天，其餘夜晚；頁面開著時每 5 分鐘重新判斷一次。
- 頁首的配色鈕依序切換「跟著台北時間 → 白天 → 夜晚」，選擇存在這個瀏覽器的 `localStorage`（鍵名 `xiaoji-theme`），存不了就只維持到關閉頁面。
- 沒有 JavaScript 時沒有 `data-theme`，改依系統的淺色／深色偏好。
- `theme.js` 同時把 `<meta name="theme-color">` 改成目前配色的底色。

設計變數（`website/styles.css` 的 `:root` 是白天，`html[data-theme="night"]` 是夜晚；沒有 JavaScript 且系統偏好深色時，`@media (prefers-color-scheme: dark)` 內有一份相同的夜晚值）：

| 變數 | 白天 | 夜晚 |
|---|---|---|
| `--bg` | `#fff7f2` | `#1f151f` |
| `--surface` | `rgba(255, 255, 255, 0.84)` | `rgba(48, 34, 47, 0.8)` |
| `--surface-strong` | `rgba(255, 250, 246, 0.92)` | `rgba(36, 25, 35, 0.9)` |
| `--surface-soft` | `rgba(255, 255, 255, 0.58)` | `rgba(255, 235, 245, 0.045)` |
| `--ink` | `#3a2a35` | `#fbeff3` |
| `--ink-soft` | `#6f5867` | `#d9bfcb` |
| `--ink-faint` | `#7a6371` | `#b39aa7` |
| `--line` | `rgba(140, 90, 110, 0.16)` | `rgba(255, 220, 235, 0.14)` |
| `--line-strong` | `rgba(140, 90, 110, 0.3)` | `rgba(255, 220, 235, 0.28)` |
| `--accent` | `#e8789f` | `#ff9ec4` |
| `--accent-text` | `#b8487a` | `#ffb3d1` |
| `--accent-2` | `#8c7ad6` | `#c3b1ff` |
| `--accent-2-text` | `#6b58bf` | `#d3c6ff` |
| `--mint` | `#3f9c80` | `#7fdcbc` |
| `--mint-text` | `#2c7d65` | `#8fe6c6` |
| `--warn-text` | `#a86a12` | `#ffc46b` |
| `--danger-text` | `#c23d5c` | `#ff8fa6` |
| `--on-accent` | `#4a1c33` | `#3d2614` |
| `--button-from` | `#e8789f` | `#ffc98a` |
| `--button-to` | `#f19a84` | `#ff9ec4` |
| `--pink-pale` | `#ffe4ee` | `rgba(255, 158, 196, 0.16)` |
| `--lavender-pale` | `#ece6ff` | `rgba(195, 177, 255, 0.16)` |
| `--mint-pale` | `#daf3ea` | `rgba(127, 220, 188, 0.14)` |
| `--peach-pale` | `#ffe9da` | `rgba(255, 201, 138, 0.16)` |
| `--scene-pink` | `rgba(255, 196, 216, 0.62)` | `rgba(255, 120, 175, 0.16)` |
| `--scene-lavender` | `rgba(222, 211, 255, 0.62)` | `rgba(170, 140, 255, 0.16)` |
| `--scene-mint` | `rgba(200, 238, 222, 0.62)` | `rgba(110, 220, 180, 0.11)` |
| `--scene-peach` | `rgba(255, 215, 186, 0.66)` | `rgba(255, 190, 120, 0.15)` |
| `--wall-month-0` | `#e0557f` | `#ff9ec4` |
| `--wall-month-1` | `#ee8aa9` | `#d27aa0` |
| `--wall-month-2` | `#f6b9cc` | `#9b5578` |
| `--wall-older` | `#fbdde6` | `#664058` |
| `--wall-plain` | `#cdbff2` | `#6c5aa8` |
| `--dot` | `rgba(160, 100, 120, 0.2)` | `rgba(255, 220, 235, 0.16)` |
| `--shadow` | `0 24px 60px rgba(150, 90, 100, 0.14)` | `0 28px 70px rgba(0, 0, 0, 0.36)` |
| `--shadow-soft` | `0 12px 32px rgba(150, 90, 100, 0.1)` | `0 14px 36px rgba(0, 0, 0, 0.24)` |
| `--focus` | `#b8487a` | `#ffc98a` |

用法：`--ink` 一般文字、`--ink-soft` 說明文字、`--ink-faint` 次要標記；`--accent-text`／`--accent-2-text` 是放在底色上的強調文字（對比足夠）；`--accent` 是填色；按鈕與徽章用 `--button-from` → `--button-to` 漸層，上面的字用 `--on-accent`；`*-pale` 是淡色底；`--scene-*` 是背景色調；`--wall-*` 是格子牆依加入月份的四個色階（本月最深）與沒有加入日期時的單一顏色，對比由 `test/guildWall.test.js` 檢查（格子的邊線對頁面至少 3:1，相鄰色階至少 1.25:1）。改顏色時兩套都要改，並更新上表。

`support.css` 讀的是 `--support-ink` 與 `--support-line`（在 `styles.css` 指向 `--ink`、`--line`），因為遊戲頁的 `game.css` 也定義了 `--ink`，直接共用會讓客服彈窗在遊戲頁變成深底深字。

### 字體

全站只有兩種字，分工固定；客服對話另外用訪客裝置的內建字型（變數都在 `website/styles.css` 的 `:root`）：

- **閱讀與操作：`--font`，昭源環方（Chiron GoRound TC，圓角黑體）。** 內文、選單、按鈕、卡片標題、數字與狀態、政策、常見問題都用它。粗細 400 到 800；內文字級是 17px（`html { font-size: 106.25% }`）。
- **小吉的聲音：`--font-hand`，Xiaoji Hand（手寫字）。** 只用在小吉自己說的話：各頁大標（`h1`）、區塊大標（`.section-heading h2`、`.guide-section-head h2`、狀態頁的三個區塊大標）、標語上方那一行（`.eyebrow`）、對話卡（`.speech-card`）、陪伴泡泡（`.support-companion-bubble`）、品牌名與名牌（`.brand strong`、`.profile-badge`），以及手繪的小符號（`.brand-mark`、`.metric-icon`、`.feature-glyph`、`.value-card > span`、`.sparkle`、`.invite-step-number`、配色鈕與搜尋框的圖示）。
- **客服對話：`--font-system`，訪客裝置的內建字型。** 右下角自助客服的對話視窗（標題、常見問題按鈕、問答泡泡、輸入框、送出鈕）整個用它，寫在 `support.css` 的 `.support-dialog:not(.is-policy)`。原因：AI 的回答和訪客打的字是自由文字，會出現網站字型子集沒有的字；如果用昭源環方，同一句話裡就會有幾個字換成別的字型。客服以讀資訊為主，所以整個視窗統一用裝置字型。同一個彈窗顯示政策時（`.is-policy`）是網站自己的文字，仍用昭源環方。不要把這個變數改成含有子集字型的清單（`test/siteFont.test.js` 會擋）。
- 手寫字比黑體小又細，所以用它的元素一律寫成 `font-size: calc(<原本的大小> * var(--hand-size))`（目前 1.41），並加上 `-webkit-text-stroke: var(--hand-stroke)`（0.8px）。新增手寫元素時照這個寫法，不要再回到「整站放大」的做法。
- 判斷用哪一種：是小吉在說話、或是她的名字與手繪符號，用手寫；訪客要讀、要查、要按的，用昭源環方。卡片裡的小標題（`h3`）、常見問題的題目、政策的標題都屬於後者。
- 兩種字都放在 `website/assets/fonts/`，由網站自己提供，頁面不向其他主機載入字型（`test/siteFont.test.js` 會檢查）。它們都是依網站文字做的子集（`scripts/build-site-font.py`），授權檔放在字型旁邊：
  - `chiron-goround-tc.woff2`：昭源環方，一個可變粗細的檔（400 到 800），含網站用到的每一個字。授權是 `chiron-goround-tc.OFL.txt`（SIL OFL 1.1，沒有保留字型名稱，所以子集沿用原名）。
  - Xiaoji Hand 分成下面兩個檔，授權是 `OFL.txt`（辰宇落雁體，SIL OFL 1.1；原名是保留名稱，所以子集改名）。
  - `xiaoji-hand.woff2`：小吉的聲音會用到的字，每一頁都下載。腳本自己找出這些字：樣式表裡所有寫了 `font-family: var(--font-hand…)` 的規則在各頁對到的元素文字、所有 `data-companion` 的句子，以及 `app.js`、`siteChrome.js`、`theme.js` 的文字（對話卡的台詞與配色鈕的圖示）。清單寫在 `xiaoji-hand.voice.txt`。
  - `xiaoji-hand-more.woff2`：網站其餘的字的手寫版。只有手寫元素出現第一個檔沒有的字時，瀏覽器才會去下載，所以漏掉的字仍然是手寫，只是多下載一個檔。
  - `styles.css` 裡 `generated:site-font` 標記之間的三條 `@font-face` 是腳本寫的，不要手改；手寫字的哪個字在哪個檔，由其中的 `unicode-range` 決定。
  - 手寫字沒有的字由昭源環方補上；昭源環方子集也沒有的字由訪客裝置自己的字型顯示。官網上會出現這種字的地方只有客服對話，所以它整個改用裝置字型（見上）；狀態頁與伺服器數的即時資料都是網站寫好的句子加數字，不會遇到。
- `.css` 檔的註解也算網站文字，新增中文註解會讓 `test/siteFont.test.js` 要求重做子集，所以樣式表的新註解用英文寫。


## 6. 動畫與互動

系統開啟「減少動態效果」（`prefers-reduced-motion: reduce`）時，下列動畫一律停用，內容直接顯示。這是最高規則：任何動畫都不能蓋過它，官網也不提供「強制開啟動畫」的開關。全站的減少動態規則（`styles.css` 最後一段）把動畫與過渡的時間和**延遲**都歸零；新增的 `@keyframes` 只能被用在 `@media (prefers-reduced-motion: no-preference)` 裡，`test/guildWall.test.js` 會檢查，沒照做測試就失敗。

| 效果 | 實作 | 觸發 |
|---|---|---|
| 區塊淡入 | `.reveal`；只有 `html.js` 時才先隱藏，`siteChrome.js` 捲到時加 `.is-visible` | 區塊進入畫面 |
| 背景色調漸變 | `html[data-scene]` 切換 `--scene`（以 `@property` 註冊，可以平滑過渡），`body::before` 的光暈讀它 | 區塊捲到畫面中間，讀該區塊的 `data-scene`（pink、lavender、mint、peach） |
| 頁首變化 | 頁面頂端時頁首透明；捲動超過 24px 加 `.is-scrolled`，變成較矮的毛玻璃底 | 捲動 |
| 目前區塊 | 導覽中指向該區塊的連結加 `.is-active` 與 `aria-current="location"` | 同背景色調 |
| 陪伴泡泡 | `siteSupport.js` 的 `say(text)` 在右下角小吉按鈕上方顯示約 5 秒（寬度 620px 以下約 3 秒、最寬 210px）；同一句台詞每次開頁只說一次，往回捲不會再出現。泡泡設 `aria-hidden`，只重複頁面已有的資訊，點擊會穿過它按到底下的頁面 | 區塊捲到畫面中間，讀該區塊的 `data-companion` |
| 頭像看向游標 | `app.js` 依游標在頭像框內的位置設定 `--look-x`、`--look-y`（-1～1）：頭像框 3D 微轉、插畫反向位移，眼珠圖層往游標方向移動 | 游標在頭像框內（只在有滑鼠的裝置） |
| 頭像開心 | 點擊或用鍵盤按頭像（它是按鈕，名稱「摸摸小吉」）：加上 `.is-happy`，笑臉圖層淡入、眼珠圖層淡出，跳一下、冒出 ♡ ✦、對話卡換一句 `HAPPY_LINES` 的台詞，約 1.8 秒後恢復 | 點擊 |
| 配色切換 | 背景與文字顏色 0.5 秒過渡 | 配色鈕或台北時間到點 |
| 格子彈出（甲） | `guildWall.css` 的 `guild-cell-pop`：亮著的格子依加入順序逐格彈出，全部約 1.2 秒；只播一次（第一次捲到格子牆時），之後不重播 | 格子牆第一次進入畫面（只在沒有開減少動態時） |
| 本月輪廓擴散（丁） | `guildWall.css` 的 `guild-ring`：本月加入的格子外框向外擴散，只擴散 3 次；之後與減少動態下一樣，留下靜態外框、其他格子變淡 | 使用者勾選「本月資料」 |
| 時光回放 | `guildWall.js` 的播放：用程式逐日推進滑桿，格子牆與階梯線一起回到那一天，3 到 8 秒走完；不會自己開始，也沒有自動播放 | 使用者按「播放」（減少動態下沒有播放鍵，滑桿仍可拖曳與用鍵盤） |

### 頭像圖層

底圖 `website/assets/xiaoji-hero.png`（1254×1254，HTML 標示 1024×1024）永遠保持原樣。其餘圖層都是同尺寸、只有局部不透明的 PNG，疊在底圖上方，並跟底圖使用同一個位移。頁面上的底圖與笑臉載入的是縮成 1024×1024 的 WebP 複本（`xiaoji-hero.webp`、`xiaoji-hero-smile.webp`，每張約 1.5 MB 降到 50 KB 以下，肉眼看不出差別）；三張眼睛圖層很小，維持 PNG。所有圖層都畫在同一個方框裡，所以尺寸不同也一樣對齊：

| 圖層 | 檔案 | 作用 |
|---|---|---|
| 眼白補丁 | `website/assets/xiaoji-hero-eyes-white.png` | 只有兩個眼眶不透明，用眼白蓋住原本畫上的虹膜。 |
| 眼珠 | `website/assets/xiaoji-hero-eyes.png` | 從底圖剪下的兩個虹膜與瞳孔，跟著游標移動：左右最多為頭像寬度的 0.72%，上下最多 0.16%（原圖虹膜上緣藏在眼皮下，往下移太多會露出切邊）。 |
| 眼眶遮罩 | `website/assets/xiaoji-hero-eyes-mask.png` | 只當 CSS `mask` 用，讓眼珠只出現在眼眶裡。 |
| 笑臉 | `website/assets/xiaoji-hero-smile.png` | 只有臉部不透明（邊緣柔化），開心時淡入。 |

眼珠沒有移動時，這幾層疊起來跟底圖幾乎一模一樣，所以載入失敗或沒有 JavaScript 時只會看到原圖。眼珠圖層（`[data-eye-layer]`）預設是 `hidden`：只有在有滑鼠、沒有開「減少動態效果」，而且眼白和眼珠兩張圖都載入成功時，`app.js` 才會顯示它，避免畫面出現只有眼白、沒有眼珠的情況。

素材的做法（換插畫時照做）：

1. 用圖片編輯 AI（例如 Nano Banana）以底圖為輸入，各產生一張「只把表情改成閉眼開心笑」與「只把虹膜和瞳孔塗成眼白、其他完全不變」的圖。產生的圖必須跟底圖對齊（沒有位移），否則重做。
2. 把產生的圖縮放成底圖的尺寸。笑臉圖只保留臉部的橢圓範圍（羽化約 28px）。
3. 用「底圖與去眼珠圖的差異」找出眼眶與虹膜：眼眶等於去眼珠圖裡的亮白區域加上差異區域；虹膜等於眼眶裡不是原圖眼白的部分。眼白補丁取去眼珠圖的眼眶範圍；眼珠圖層取底圖的虹膜範圍；遮罩取眼眶範圍並往內縮 1px。
4. 透明像素的顏色要清成 0，檔案才會小（眼睛相關的三張各約 10–25 KB）。
5. 從 PNG 重做頁面載入的兩張 WebP（`test/websiteGuide.test.js` 會檢查它們是 WebP 而且夠小）：
   ```
   ffmpeg -i website/assets/xiaoji-hero.png -vf scale=1024:1024:flags=lanczos -c:v libwebp -quality 80 -compression_level 6 -preset picture website/assets/xiaoji-hero.webp
   ffmpeg -i website/assets/xiaoji-hero-smile.png -vf scale=1024:1024:flags=lanczos -c:v libwebp -quality 80 -compression_level 6 -preset picture website/assets/xiaoji-hero-smile.webp
   ```
6. 用瀏覽器確認：眼珠在原位時跟底圖看不出差別；往四個方向看時，眼珠不會跑出眼皮外。

## 7. 搜尋與篩選

- 網址保存條件：`guide.html?q=關鍵字&cat=分類&who=public|admin`。打開網址會套用條件；之後每次修改都用 `history.replaceState` 更新網址，可以直接分享。不認得的分類或對象會被忽略。
- 關鍵字：比對整個項目的文字（名稱、用途、使用方式、限制、指令與子指令），不分大小寫與全形半形；空白分開的每個詞都要出現。以 `/` 開頭的詞（例如 `/remind`）只比對指令本身。
- 有關鍵字時，符合的功能會自動展開「如何使用」與「使用限制」。
- 首頁的搜尋框是普通的 GET 表單，送出到 `guide.html?q=`，沒有 JavaScript 也能用。

## 8. 沒有 JavaScript 時

搜尋引擎、連結預覽、閱讀模式與大多數 AI 讀網頁的工具都不執行 JavaScript，所以：

- 功能與指令清單事先寫在 HTML 裡，沒有 JavaScript 也能完整閱讀；搜尋表單在 JavaScript 啟動前是 `hidden`，不會出現一個不能用的搜尋框。
- `.reveal` 只在 `html.js` 時才先隱藏。
- 手機寬度下，沒有 JavaScript 時導覽連結直接排在頁首下方，不需要選單鈕。
- 配色依系統的淺色／深色偏好。
- 格子牆與時光回放（第 12 節）是 JavaScript 內容：沒有 JavaScript 時整塊維持 `hidden`，不顯示任何數字，也不會被搜尋引擎當成頁面內容；`llms.txt` 與 JSON-LD 的伺服器數只能來自狀態 API，不從圖上抄。
- 即時資料（版本、狀態）沒有 JavaScript 時不會更新，維持「讀取中」；首頁的產生區塊 `home-noscript` 會在 `<noscript>` 裡說明數字需要 JavaScript，並給公開概況 API 的網址。讀網頁的 AI 要拿到真實的版本與狀態，必須讀公開 API；`llms.txt` 與 `llms-full.txt` 也會寫明網址與欄位意思（第 11 節）。

## 9. 常見修改

- 新增或修改功能說明：改 `src/platform/catalogs/publicFeatureCatalog.js` → `npm run site:render`（同時更新 `website/` 的複本與頁面）。
- 新增指令：照 `docs/ARCHITECTURE.md` 第 6.1 節，最後執行 `npm run site:render`。
- 換首頁功能亮點：改 `scripts/render-website-guide.js` 的 `HOMEPAGE_HIGHLIGHTS` → `npm run site:render`。
- 填入或更換邀請連結：改 `scripts/render-website-guide.js` 的 `INVITE.clientId`（小吉的應用程式 ID，只放 17 到 20 位數字，不放 token），再執行 `npm run site:render`。邀請連結只在這個腳本裡組出來：OAuth2 範圍是 `bot` 與 `applications.commands`，權限是 `docs/MANAGEMENT_ISOLATION.md`「最小權限建議」的八項（`309237763136`），`test/websiteInvite.test.js` 會比對文件與程式。要改權限，先改那份文件。改了客服答案（`website/siteSupport.js`）或這裡的文字後，也執行 `node scripts/build-support-knowledge.js`。
- 新增一個頁面區塊：在 HTML 加 `<section id="…" data-scene="…" data-companion="…">`，在本文件第 3 節的表補一列；需要導覽連結就加在 `nav#site-nav`。
- 調整顏色：改 `website/styles.css` 兩套變數（夜晚值在兩個地方），更新第 5 節的表。
- 換網站網址（例如改用自訂網域）：改 `scripts/render-website-seo.js` 的 `SITE_ORIGIN` → `npm run site:render`（網站地圖、canonical、連結預覽與結構化資料的網址一起更新）。狀態 Worker 只回應 `cloudflare/status-worker/src/index.mjs` 的 `ALLOWED_ORIGINS` 列出的網址（即時狀態與官網客服），新網址要先加進清單並部署 Worker，否則這兩塊會讀不到；連結預覽圖上印著網址，也要改 `scripts/render-share-card.js` 再重畫。目前官網是 `https://xiaoji.xicheng.tw`（2026-12-17 起）；原本的 `https://xiaoji-zeta.vercel.app` 仍是同一個 Vercel 專案、提供同一個網站，所以 Worker 兩個都接受。
- 改某一頁的搜尋結果標題、描述或結構化資料類型：改 `scripts/render-website-seo.js` 的 `SITE_PAGES`，不要改頁面的 `<head>`（那是產生區塊）→ `npm run site:render`。
- 改首頁大標（`index.html` 的 `h1`）：第一行每個詞組包在 `<span class="hero-phrase">`，只在詞組之間斷行；字級上限是 `.hero-copy` 寬度的 1/6.8（`100cqi / 6.8`），因為第一行用手寫字約 6.5 個字寬。第一行變長或換字時，量新的寬度再改這個數字；`test/websitePublicSmoke.test.js` 會檢查詞組。對話卡（`.speech-card`）放在頭像左下角，避開右下角的客服按鈕。
- 換網站圖示：照第 2 節那一列的裁切與尺寸重做三個檔案，檔名不變；每一頁 `<head>` 的三行 `<link>` 不用動。
- 改回應標頭或快取：改 `website/vercel.json`，`test/websiteSeo.test.js` 會檢查字型沒有被設成長快取。
- 網站出現字型裡沒有的新字，或改了大標、對話卡台詞、陪伴泡泡的句子，或新增用手寫字的樣式規則：重跑 `scripts/build-site-font.py`（用法與兩個原始字型檔的來源在檔案開頭），它會重做三個字型檔與 `styles.css` 的 `@font-face`；`test/siteFont.test.js` 會在網站有新字、或大標與泡泡出現新字時提醒。
- 換連結預覽圖：改 `scripts/render-share-card.js` 的頁面（只能用網站已經有的字，手寫字是網站文字的子集）→ `node scripts/render-share-card.js`（要 Google Chrome 與 ffmpeg；Chrome 不在預設位置時加 `--chrome <路徑>`）→ 檔名或尺寸變了才改 `SHARE_IMAGE` → `npm run site:render`；測試會讀 JPEG 的實際尺寸比對，並要求 1200×630、300 KB 以下。
- 換首頁的實際畫面：圖放 `website/assets/screens/`，一律 WebP，成員名稱與頭像要先遮掉。目前五張的做法（`docs/images/` 的原圖不動）：
  ```
  ffmpeg -i docs/images/readme/farm.gif -c:v libwebp_anim -lossless 1 -loop 0 website/assets/screens/farm.webp
  ffmpeg -i docs/images/readme/kitchen.gif -c:v libwebp_anim -lossless 1 -loop 0 website/assets/screens/kitchen.webp
  ffmpeg -i docs/images/turtle-soup-start.png -c:v libwebp -quality 85 -compression_level 6 website/assets/screens/turtle-soup.webp
  ffmpeg -i docs/images/games-catalog.jpg -vf crop=480:300:20:310 -c:v libwebp -quality 85 -compression_level 6 website/assets/screens/game-catalog.webp
  ffmpeg -i docs/images/checkers-board.png -vf crop=372:372:0:148 -c:v libwebp -quality 85 -compression_level 6 website/assets/screens/checkers.webp
  ```
  在 `index.html` 的 `screens` 區塊改 `<figure>`，每張 `<img>` 都要有說明內容的 `alt`、實際的 `width`／`height` 與 `loading="lazy"`，按鈕上的張數跟著改；五張合計要在 200 KB 以下。像素動畫加 `class="is-pixel"`，放大時才不會糊。`test/websiteGuide.test.js` 會檢查這些，也會比對「遊戲目錄」說明裡的遊戲數跟遊戲目錄一致。
- 新增頁面：沿用頁首結構與 `theme.js`（`<head>`、不加 `defer`）、`siteSupport.js`、`siteChrome.js`（依序 `defer`），並在第 2、3 節補上，再把它加進 `scripts/render-website-seo.js` 的 `SITE_PAGES`（網站地圖、`llms.txt` 的頁面清單與該頁 `<head>` 的產生區塊；`test/websiteSeo.test.js` 會比對 `website/` 裡的 HTML 檔），頁面 `<head>` 放一組 `generated:seo-head` 標記（不要自己寫 `<title>`、description 或 canonical），並把導覽連結補到其他頁的 `nav#site-nav`。

## 10. 驗證

```
npm run site:render
npm run check
npm run site:check
node --test test/commandDocs.test.js test/statusData.test.js test/policyPublication.test.js test/websiteSeo.test.js test/guildWall.test.js test/websiteOverviewCount.test.js test/liveFeatureStatus.test.js
```

本機預覽：`npm run site:preview`（預設 http://localhost:4173）。本機預覽讀不到正式狀態 API（跨來源限制），即時資料會顯示「未知」，這是正常的。

## 11. 給搜尋引擎與 AI 讀的內容

`scripts/render-website-seo.js` 產生兩類內容，來源都是公開資料（功能清冊、指令目錄、邀請設定 `INVITE`、政策頁、客服 FAQ），改了來源就執行 `npm run site:render`，`npm run check` 會比對，沒重新產生會失敗。

**網站根目錄的四個純文字檔**

- `robots.txt`：所有公開頁面都允許。搜尋與回答型爬蟲（Googlebot、Bingbot、OAI-SearchBot、ChatGPT-User、Claude-SearchBot、Claude-User、PerplexityBot、Perplexity-User 等）完整允許；訓練型爬蟲（GPTBot、ClaudeBot、Google-Extended、Applebot-Extended、CCBot）可以讀頁面，但不能讀 `/assets/` 的角色插圖。清單是腳本裡的 `SEARCH_AND_ANSWER_AGENTS` 與 `TRAINING_AGENTS`（2026-12-01 使用者決定）。最後一行指向 `sitemap.xml`。
- `sitemap.xml`：列出 `SITE_PAGES` 的每一頁，網址一律是 `SITE_ORIGIN` 加頁面路徑。不寫 `lastmod`：寫不準的日期比不寫更糟。
- `llms.txt`：給 AI 的短摘要，依 llms.txt 慣例（標題、引言、帶連結的清單）寫成：重點事實、邀請小吉、官網各頁、功能分類、即時資料 API、原始碼與社群、聯絡方式。
- `llms-full.txt`：邀請小吉（含每項權限的用途）、全部公開功能（用途、使用方式、使用限制、對象）、全部公開斜線指令、常見問題（與官網客服知識庫同一份 `FAQS`，所以兩邊答案一致）、政策全文。

**每一頁的產生區塊**（第 4 節的表）

- `seo-head`：`<title>`、description、絕對網址的 canonical、Open Graph（`og:*`）、`twitter:card` 與一段 JSON-LD。標題與描述寫在 `SITE_PAGES`，每頁各一個，不可重複；頁面自己的 `<head>` 不再寫這些。canonical 讓 `guide.html?cat=…` 這類帶參數的網址都歸到同一頁。
- JSON-LD：每頁有 `WebPage`（常見問題頁是 `FAQPage`，題目與答案同頁面上看得到的）與指回首頁的 `BreadcrumbList`；首頁另有 `WebSite` 與 `SoftwareApplication`（名稱、別名 Xiaoji、`applicationCategory`、`operatingSystem: Discord`、`featureList`＝公開功能清冊的功能名稱、`installUrl`＝邀請連結、`softwareHelp`＝常見問題頁、`sameAs`＝公開原始碼與官方社群）。**不寫** `offers`、價格、`softwareVersion`、評分、評論與日期：會過期或不是事實。`SoftwareApplication` 因為沒有價格與評分，不會得到 Google 的商品豐富結果，這是刻意的；目的是讓搜尋引擎與 AI 知道小吉是什麼。
- Google Search Console 的所有權驗證標記（`<meta name="google-site-verification" …>`，HTML 標記方式、網址前置字元資源）只寫在首頁的 `seo-head`，值是腳本裡的 `SITE_VERIFICATION.google`。這個值本來就公開，不是機密；**不要移除**，移除後 Search Console 會取消驗證。要用 Bing Webmaster Tools 手動驗證時，同樣在 `SITE_VERIFICATION` 加 `msvalidate.01` 的值。不用「HTML 檔案」方式，因為 `website/` 裡每個 HTML 檔都必須是 `SITE_PAGES` 的一頁。
- 連結預覽圖是 `SHARE_IMAGE`：`website/assets/share-card.jpg`，1200×630，所以 `twitter:card` 是 `summary_large_image`（連結預覽顯示成大圖）。粉色底、左邊是首頁大標與農場、廚房的像素畫面，右邊是角色圖（2026-12-06 使用者選定），由 `scripts/render-share-card.js` 畫出；圖片尺寸要寫對，測試會讀 JPEG 的尺寸比對。
- `faq-list`：`faq.html` 的問題與答案（每題一個 `.faq-item`）。這一頁不可以用 `policy-page-section` 這個 class：`siteSupport.js` 會把含有它的頁面（只給沒有 JavaScript 的瀏覽器看的政策頁）導回首頁。
- `home-noscript`：首頁沒有 JavaScript 時的說明（第 8 節）。

寫這些檔案與區塊的規則（`test/websiteSeo.test.js` 會檢查）：

- 版本、使用小吉的伺服器數與運作狀態會變，**不寫進任何靜態檔案**，只寫公開 API 的網址與欄位意思；檔案裡唯一允許的版本號是政策版本（政策頁本來就公開）。
- 聯絡信箱不重複出現：檔案指向政策頁最後一段，政策全文裡的信箱以「政策與公開資料頁最後一段列出的信箱」代替（2026-12-01 使用者決定）。
- 不寫價格或「免費」：官網沒有公開說明這件事，不替營運方先下承諾（標題、描述、結構化資料與文字檔都一樣）。
- 不出現私有指令名稱、私有伺服器 ID、私有路徑與 Discord ID；指令只提公開指令目錄裡的。唯一的例外是小吉自己的應用程式 ID，只出現在邀請連結的 `client_id=` 裡（官網的邀請按鈕本來就公開它）。
- 邀請連結只在 `scripts/render-website-guide.js` 的 `INVITE` 組出來：首頁的按鈕、`llms.txt`、`llms-full.txt` 與首頁 JSON-LD 的 `installUrl` 都是同一個值，測試會逐一比對；要改權限先改 `docs/MANAGEMENT_ISOLATION.md`。
- 每個網址都必須是本站頁面（連結的 `#片段` 必須是該頁真的有的 id）、`website/` 裡的檔案、狀態 API、邀請連結或 `EXTERNAL_LINKS` 列的官方地方。
- 網站網址只在 `SITE_ORIGIN` 一處；狀態 API 的網址讀自頁面的 `xiaoji-api-base`。

## 12. 伺服器數視覺化（格子牆與時光回放）

首頁「使用小吉的伺服器」卡片的下方，把同一個數字畫成圖（`website/guildWall.js`、`website/guildWall.css`，HTML 在首頁 `live-overview` 區塊的 `[data-guild-panel]`）。

**資料**

- 只用公開概況 API（`/api/public/overview`）的 `guilds`：`adoptedCount`（目前的伺服器數）與 `joinedByDay`（`[{ date: 'YYYY-MM-DD', count }]`，日期是台北日曆日，由小到大、不重複；只有日期與數量，沒有名稱、ID、成員數）。
- 來源是小吉讀到的各伺服器加入時間（`guild.joinedTimestamp`），由 `src/systems/status/publicStatusService.js` 依台北日期分組；任何一個伺服器沒有加入時間，整份 `joinedByDay` 送 `null`，不猜。沒有另外建每日歷史資料表。
- 狀態 Worker（`cloudflare/status-worker/src/index.mjs`）驗證：每天一筆、日期是真的日曆日且不晚於快照那天、數量是正整數、最多 1000 天、**各日數量加總必須等於 `adoptedCount`**；不合就把 `joinedByDay` 當 `null`（快照本身照常收下，狀態不會因為圖的欄位出問題而過期）。沒有這個欄位的舊版小吉照樣被接受（`joinedByDay` 為 `null`）。快照過期時 `adoptedCount` 與 `joinedByDay` 一起變 `null`。
- **部署順序：先 Worker、再小吉**。舊的 Worker 不認得 `joinedByDay`，會整份拒收新小吉送的快照。
- 官網自己再驗證一次同樣的規則；對不上就不畫圖。

**畫面與狀態**

| 狀態 | 條件 | 畫面 |
|---|---|---|
| 完整 | 數字正常、`joinedByDay` 加總等於數字 | 格子牆（依加入月份上色）、里程碑、圖例、階梯累計圖與時光回放、「本月資料」、資料表、圖的限制 |
| 同一天 | 全部伺服器同一天加入 | 格子牆與文字，不畫階梯圖（只有一個點） |
| 單色 | 數字正常，但沒有可用的 `joinedByDay` | 格子牆不分顏色、里程碑，註明「加入日期暫時無法確認」，沒有回放與資料表 |
| 暫時無法確認 | `adoptedCount` 是 `null`（快照過期，或小吉還沒讀到伺服器） | 卡片與圖區都只寫「暫時無法確認」與最後更新時間；不顯示 0、舊數字或舊圖 |
| 連不上 | 概況讀不到 | 整塊隱藏；卡片維持「—」，沿用「即時資料暫時無法取得」 |

- 正常時圖的最後一點必須等於卡片上的數字；圖下一定寫「目前仍在的伺服器，依加入日累計」；文字只講事實，不寫「已驗證」「官方認證」，與 Discord 的核對只靠本機工具，官網不宣稱。
- 格子：一格一個伺服器，依加入日由左上排到右下，不顯示任何名稱。格子總數固定為「下一個里程碑」（25、50、100、250、500、1000；現在 22 個就是 25 格亮 22 格，剛好 25 個就換 50），不為了填滿版面放大格子，欄數隨格子總數增加：25 格以內 5 欄、100 格以內 10 欄、更多 25 欄。超過 500 個才每格 10 個並標「1 格 = 10 個」（最後一格可能只有一半）。伺服器離開時亮的格子就減少，「下一站」跟著現況算，沒有鎖死的成就。
- 顏色：台北日曆月，本月、上個月、上上個月各一個色階（本月最深），更早的合併成最淺一色，一定有圖例；排列順序本身已經帶出加入先後，顏色不是唯一的資訊。
- 無障礙：格子牆與圖用 `role="img"` 加一句摘要（「小吉目前在 N 個伺服器，最近一個在 X 月 X 日加入」），格子本身 `aria-hidden`；滑桿可用鍵盤，`aria-valuetext` 念出「8/28，已有 8 個」；「查看資料表」收合區有同一份日期與數量；滑桿、播放鍵與「本月資料」的點擊範圍至少 44px。
- 手機：欄數與電腦版相同，格子隨寬度縮小；滑桿與播放鍵滿版。

**減少動態**

- 預設就是最終畫面。「先隱藏再彈出」的初始狀態（`data-intro="pending"`）只有在 `matchMedia('(prefers-reduced-motion: reduce)')` 不成立時，程式才會設定；CSS 的隱藏規則也只寫在 `no-preference` 裡，所以開了減少動態的人永遠看不到隱藏狀態，也沒有延遲。程式監聽設定的改變：中途開啟時立刻丟掉隱藏狀態、停止回放。
- 時光回放由使用者操作（拖曳或按播放），程式逐日推進，CSS 管不到，所以由 `createPlayer` 檢查 `matchMedia`：減少動態下播放鍵不出現、播放中改設定會在下一步停下；滑桿仍可用。程式裡所有計時都經過傳進去的 `timers`，測試用假計時器驅動。
- 「本月資料」在減少動態下只有靜態外框；沒有本月加入的伺服器時顯示「本月還沒有新加入的伺服器」，不播動畫。

**已知限制**（圖旁的「這張圖的限制」也寫了）

1. 已經離開的伺服器不在裡面，所以圖不是「過去每天的實際數字」，只是「目前仍在的伺服器依加入日累計」。
2. 踢掉小吉後重新邀請的伺服器，加入日是重新邀請的那天。
3. 加入日期是小吉讀到的伺服器加入時間，沒有另外保存逐日的歷史紀錄，所以不能拿過去某一天的數字來核對；資料庫裡「第一次出現」的日期只代表資料庫開始使用的時間，不是加入日。

**隱私**：公開的只有日期加數量；政策文字不動（政策版本維持 1.3.4，現有「公開資料聲明」已寫去識別化的整體資訊、不公開伺服器名稱）。之後若有別的政策變動，再一起升版本並補上「伺服器數與加入日期」的明文。
