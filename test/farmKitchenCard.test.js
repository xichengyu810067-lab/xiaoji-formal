'use strict';

// The farm card and the kitchen card as the farmer meets them: the embed with its buttons and selects, every control
// answered through the real component handler and the real coin database, the kitchen's two-step gift, and the limits
// of Discord (an embed's size, a select's options, a custom ID's length).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-farm-card-'));
process.env.COIN_DB_PATH = path.join(root, 'farm.sqlite');
process.env.COIN_TIMEZONE = 'Asia/Taipei';

const { initializeNewCoinDatabase, resetCoinDatabaseForTests, withCoinDatabase } = require('../src/systems/economy/storage/coinDatabase');
const { adjustPlayerBalance } = require('../src/systems/economy/coinService');
const { FARM_RULES } = require('../src/systems/farm/farmCatalog');
const farm = require('../src/systems/farm/farmService');
const rules = require('../src/systems/farm/farmRules');
const { handleFarmComponent, openKitchenPanel } = require('../src/systems/farm/discord/farmDiscord');
const { flushSwaps, pendingSwapCount } = require('../src/systems/farm/discord/cardDelivery');
const pictures = require('../src/systems/farm/visual/farmPicture');
const { decodeGif, decodePng } = require('./fixtures/pixelDecode');
const { buildFarmPanel, parsePanelCustomId } = require('../src/systems/farm/discord/farmPresenter');
const { buildGiftTargetPanel, buildKitchenPanel } = require('../src/systems/farm/discord/kitchenPresenter');

const GUILD_ID = '781000000000000001';
let sequence = 0;

test.before(async () => {
  await initializeNewCoinDatabase({ expectedPath: process.env.COIN_DB_PATH });
});

// An animation leaves a swap waiting; none may carry over to the next test.
test.beforeEach(() => flushSwaps());

test.after(() => {
  resetCoinDatabaseForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

async function farmer({ coins = 0, crops = {}, dishes = {}, gifts = {}, plots = {} } = {}) {
  sequence += 1;
  const userId = `78200000000000${String(sequence).padStart(4, '0')}`;
  if (coins > 0) await adjustPlayerBalance(GUILD_ID, userId, { action: 'add', amount: coins, operatorId: 'card-admin', reason: '測試資料' });
  const state = rules.createFarmState();
  Object.assign(state.crops, crops);
  Object.assign(state.dishes, dishes);
  Object.assign(state.gifts, gifts);
  for (const [index, plot] of Object.entries(plots)) Object.assign(state.plots[index], plot);
  await withCoinDatabase((api) => {
    farm.installFarmSchema(api);
    const now = new Date().toISOString();
    api.run('INSERT INTO farm_states (user_id, state_json, revision, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
      [userId, JSON.stringify(state), now, now]);
  });
  return userId;
}

const balanceOf = (userId) => withCoinDatabase((api) => Number(
  api.get('SELECT balance FROM coin_wallets WHERE user_id = ?', [userId])?.balance ?? 0));

function embedSize(panel) {
  return panel.embeds.reduce((sum, embed) => {
    const data = embed.toJSON();
    return sum + (data.title?.length || 0) + (data.description?.length || 0) + (data.footer?.text.length || 0)
      + (data.fields || []).reduce((total, field) => total + field.name.length + field.value.length, 0);
  }, 0);
}

function controls(panel) {
  return panel.components.flatMap((row) => row.components.map((component) => component.toJSON()));
}

// A press of one control: what the handler answered with.
async function press(userId, customId, { values = [], users = null, sendFails = false, actor = userId, messageId = `msg-${userId}` } = {}) {
  const log = { updates: [], replies: [], sent: [], edits: [] };
  const interaction = {
    customId,
    user: { id: actor },
    guildId: GUILD_ID,
    inGuild: () => true,
    values,
    users,
    channel: {
      send: async (payload) => {
        if (sendFails) throw new Error('Missing Permissions');
        log.sent.push(payload);
      },
    },
    message: { id: messageId },
    replied: false,
    deferred: false,
    update: async (payload) => { log.updates.push(payload); },
    reply: async (payload) => { log.replies.push(payload); },
    editReply: async (payload) => { log.edits.push(payload); },
  };
  log.result = await handleFarmComponent(interaction);
  return log;
}

const idOf = (panel, action) => controls(panel).find((component) => parsePanelCustomId(component.custom_id)?.action === action).custom_id;
const lastCard = (log) => log.updates.at(-1);
// The fields of a card, whether it is one embed or a picture embed followed by the one with the fields.
const fieldsOf = (payload) => payload.embeds.flatMap((embed) => embed.toJSON().fields || []);
const noticeOf = (log) => lastCard(log).embeds[0].toJSON().description || '';

test('農場卡片：一張 embed、五顆按鈕和兩個選單，大小與選項都在 Discord 上限內', async () => {
  const userId = await farmer();
  const { state, time } = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state, now: time, notices: ['測試'] });
  assert.equal(panel.content, undefined);
  assert.equal(panel.embeds.length, 1);
  assert.equal(panel.embeds[0].toJSON().title, '🌾 小吉農場');
  assert.ok(embedSize(panel) <= 6000);
  assert.equal(panel.components.length, 3);
  const [water, harvest, sell, refresh, kitchen, plant, land] = controls(panel);
  assert.deepEqual([water, harvest, sell, refresh, kitchen].map((component) => parsePanelCustomId(component.custom_id).action),
    ['water', 'harvest', 'sell', 'refresh', 'kitchen']);
  assert.equal(plant.options.length, 7);
  assert.deepEqual(land.options.map((option) => option.value), ['expand']);
  for (const component of controls(panel)) assert.ok(component.custom_id.length <= 100);
  for (const option of [...plant.options, ...land.options]) {
    assert.ok(option.label.length <= 100 && (option.description || '').length <= 100);
  }
});

test('農場卡片：播種選單種滿空地、土地選單施肥與擴充，錢包同步變動', async () => {
  const userId = await farmer({ coins: 5000 });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });

  const planted = await press(userId, idOf(panel, 'plant'), { values: ['cabbage'] });
  assert.equal(planted.result.ok, true);
  assert.match(noticeOf(planted), /種下小白菜/u);
  assert.equal(await balanceOf(userId), 5000 - 4 * 5);

  // The land menu now offers fertilizer for the four growing plots and the 5th plot.
  const land = controls(lastCard(planted)).find((component) => parsePanelCustomId(component.custom_id)?.action === 'land');
  assert.deepEqual(land.options.map((option) => option.value), ['fertilize:1', 'fertilize:2', 'fertilize:3', 'fertilize:4', 'expand']);

  const fertilized = await press(userId, land.custom_id, { values: ['fertilize:2'] });
  assert.match(noticeOf(fertilized), /第 2 格施了化肥/u);
  assert.equal(await balanceOf(userId), 5000 - 20 - FARM_RULES.fertilizerPrice);

  const expanded = await press(userId, land.custom_id, { values: ['expand'] });
  assert.match(noticeOf(expanded), /擴充了第 5 格土地/u);
  assert.equal(await balanceOf(userId), 5000 - 20 - FARM_RULES.fertilizerPrice - FARM_RULES.expansionPrices[0]);
  assert.match(fieldsOf(lastCard(expanded))[0].name, /5\/8 格/u);
});

test('卡片控制項：別人按、過期、空選取與不存在的選項都是私下拒絕，卡片不變', async () => {
  const userId = await farmer({ coins: 100 });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });

  const outsider = await press(userId, idOf(panel, 'water'), { actor: '783000000000000009' });
  assert.equal(outsider.updates.length, 0);
  assert.equal(outsider.result.code, 'FARM_NOT_OWNER');
  assert.equal(outsider.replies[0].ephemeral, true);

  const stale = await press(userId, 'farm|1|burn|123');
  assert.equal(stale.result.code, 'FARM_STALE_CONTROL');

  const nothing = await press(userId, idOf(panel, 'plant'), { values: [] });
  assert.equal(nothing.result.code, 'FARM_NO_SELECTION');
  const unknownLand = await press(userId, idOf(panel, 'land'), { values: ['fertilize:99'] });
  assert.equal(unknownLand.result.code, 'FARM_NO_SELECTION');
  const unknownCrop = await press(userId, idOf(panel, 'plant'), { values: ['mango'] });
  assert.equal(unknownCrop.updates.length, 0);
  assert.equal(unknownCrop.result.ok, false);
  assert.equal(await balanceOf(userId), 100);
});

test('廚房卡片：做、吃、賣料理都在同一張卡上更新，並寫進圖鑑', async () => {
  const userId = await farmer({ crops: { cabbage: 6 } });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const farmCard = buildFarmPanel({ userId, state: opened.state, now: opened.time });

  const toKitchen = await press(userId, idOf(farmCard, 'kitchen'));
  assert.equal(lastCard(toKitchen).embeds[0].toJSON().title, '🍳 小吉廚房');
  const kitchen = lastCard(toKitchen);
  const eatMenu = () => controls(lastCard(cooked)).find((component) => parsePanelCustomId(component.custom_id)?.action === 'eat');
  assert.equal(controls(kitchen).find((c) => parsePanelCustomId(c.custom_id)?.action === 'eat').disabled, true);
  assert.equal(controls(kitchen).find((c) => parsePanelCustomId(c.custom_id)?.action === 'giftmenu').disabled, true);

  const cooked = await press(userId, idOf(kitchen, 'cook'), { values: ['cabbage-salad'] });
  assert.match(noticeOf(cooked), /做好了 1 份涼拌白菜/u);
  assert.match(noticeOf(cooked), /第一次做出涼拌白菜/u);
  assert.ok(embedSize(lastCard(cooked)) <= 6000);
  assert.deepEqual(eatMenu().options.map((option) => option.value), ['cabbage-salad']);
  assert.equal(eatMenu().disabled, undefined);

  const ate = await press(userId, eatMenu().custom_id, { values: ['cabbage-salad'] });
  assert.match(noticeOf(ate), /吃了自己做的涼拌白菜/u);
  assert.match(JSON.stringify(fieldsOf(lastCard(ate))), /成長加速 10%/u);

  await press(userId, idOf(kitchen, 'cook'), { values: ['cabbage-salad'] });
  const sellMenu = controls(lastCard(await press(userId, idOf(kitchen, 'krefresh')))).find(
    (component) => parsePanelCustomId(component.custom_id)?.action === 'selldish');
  assert.deepEqual(sellMenu.options.map((option) => option.value), ['cabbage-salad']);
  const sold = await press(userId, sellMenu.custom_id, { values: ['cabbage-salad'] });
  assert.match(noticeOf(sold), /賣出 涼拌白菜 x1，得到 16 吉幣/u);
  assert.equal(await balanceOf(userId), 16);
  assert.match(JSON.stringify(fieldsOf(lastCard(sold))), /1\/8/u);
});

test('廚房卡片：材料不夠或沒有可賣的料理，私下說明原因，卡片不變', async () => {
  const userId = await farmer();
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const kitchen = buildKitchenPanel({ userId, state: opened.state, now: opened.time });

  const noCrops = await press(userId, idOf(kitchen, 'cook'), { values: ['harvest-platter'] });
  assert.equal(noCrops.result.code, 'FARM_MISSING_INGREDIENTS');
  assert.equal(noCrops.updates.length, 0);
  const noDishes = await press(userId, idOf(kitchen, 'selldishes'));
  assert.equal(noDishes.updates.length, 0);
  assert.equal(noDishes.result.ok, false);
});

test('送禮：先選料理、再選人，收禮的人在自己的廚房收到，頻道公開一行說明', async () => {
  const giver = await farmer({ dishes: { 'radish-soup': 2 } });
  const receiver = await farmer();
  const opened = await farm.viewFarm(GUILD_ID, giver);
  const kitchen = buildKitchenPanel({ userId: giver, state: opened.state, now: opened.time });

  const menu = await press(giver, idOf(kitchen, 'giftmenu'));
  const pick = lastCard(menu);
  assert.match(pick.embeds[0].toJSON().title, /選料理/u);
  const picked = await press(giver, idOf(pick, 'giftpick'), { values: ['radish-soup'] });
  const target = lastCard(picked);
  assert.match(target.embeds[0].toJSON().title, /把 1 份蘿蔔湯送給誰/u);
  const userSelect = controls(target)[0];
  assert.equal(userSelect.type, 5);
  assert.deepEqual(parsePanelCustomId(userSelect.custom_id), { action: 'giftto', ownerId: giver, recipe: 'radish-soup' });

  const sent = await press(giver, userSelect.custom_id, { values: [receiver], users: new Map([[receiver, { id: receiver, bot: false }]]) });
  assert.equal(sent.result.ok, true);
  assert.equal(sent.sent.length, 1);
  assert.deepEqual(sent.sent[0].allowedMentions, { users: [receiver] });
  assert.match(sent.sent[0].content, new RegExp(`<@${receiver}> 1 份蘿蔔湯`, 'u'));
  assert.equal(lastCard(sent).embeds[0].toJSON().title, '🍳 小吉廚房');
  assert.match(noticeOf(sent), /送了 1 份蘿蔔湯/u);
  assert.equal((await farm.viewFarm(GUILD_ID, receiver)).state.gifts['radish-soup'], 1);
  assert.equal((await farm.viewFarm(GUILD_ID, giver)).state.dishes['radish-soup'], 1);
});

test('送禮：不能送給機器人或自己；頻道不讓發言時，卡片說明對方在廚房看得到', async () => {
  const giver = await farmer({ dishes: { 'radish-soup': 3 } });
  const friend = await farmer();
  const id = `farm|1|giftto|${giver}|radish-soup`;

  const toBot = await press(giver, id, { values: [friend], users: new Map([[friend, { id: friend, bot: true }]]) });
  assert.equal(toBot.result.code, 'FARM_GIFT_BOT');
  assert.equal(toBot.sent.length, 0);
  const toSelf = await press(giver, id, { values: [giver] });
  assert.equal(toSelf.result.code, 'FARM_GIFT_SELF');
  const noValue = await press(giver, id, { values: [] });
  assert.equal(noValue.result.code, 'FARM_NO_SELECTION');

  const quiet = await press(giver, id, { values: [friend], sendFails: true });
  assert.equal(quiet.result.ok, true);
  assert.match(noticeOf(quiet), /頻道沒有通知到對方/u);
  assert.equal((await farm.viewFarm(GUILD_ID, friend)).state.gifts['radish-soup'], 1);
});

test('送禮的選項只列自己做的料理；沒有料理時選單停用，送禮鈕也停用', async () => {
  const userId = await farmer({ gifts: { 'radish-soup': 1 } });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const kitchen = buildKitchenPanel({ userId, state: opened.state, now: opened.time });
  assert.equal(controls(kitchen).find((c) => parsePanelCustomId(c.custom_id)?.action === 'giftmenu').disabled, true);
  // A gift can be eaten but not given on.
  assert.equal(controls(kitchen).find((c) => parsePanelCustomId(c.custom_id)?.action === 'eat').disabled, undefined);

  const pick = await press(userId, `farm|1|giftmenu|${userId}`);
  const giftSelect = controls(lastCard(pick))[0];
  assert.equal(giftSelect.disabled, true);
});

test('/kitchen pantry 打開的是廚房卡片', async () => {
  const userId = await farmer({ crops: { corn: 2 } });
  const replies = [];
  const result = await openKitchenPanel({
    user: { id: userId }, guildId: GUILD_ID, inGuild: () => true, replied: false, deferred: false,
    reply: async (payload) => { replies.push(payload); },
  });
  assert.equal(result.ok, true);
  assert.equal(replies[0].ephemeral, true);
  assert.equal(replies[0].embeds[0].toJSON().title, '🍳 小吉廚房');
  assert.match(JSON.stringify(fieldsOf(replies[0])), /玉米 x2/u);
});

test('卡片 custom ID：只認得農場與廚房的控制項，giftto 要帶已知的料理', () => {
  const owner = '760000000000000002';
  assert.equal(parsePanelCustomId(`farm|1|giftto|${owner}|radish-soup`).recipe, 'radish-soup');
  assert.equal(parsePanelCustomId(`farm|1|giftto|${owner}|mud-pie`), null);
  assert.equal(parsePanelCustomId(`farm|1|giftto|${owner}`), null);
  assert.equal(parsePanelCustomId(`farm|1|water|${owner}|extra`), null);
  assert.equal(parsePanelCustomId('farm|1|plant|abc'), null);
  assert.equal(parsePanelCustomId('board|1|water|1'), null);
});

// ---- the pictures ----

const RIPE_PLOT = { crop: 'cabbage', plantedAt: Date.now() - 3600_000, readyAt: Date.now() - 1000, wateredAt: Date.now() - 1000 };
const imageOf = (payload) => payload.embeds[0].toJSON().image?.url;

test('the panel for choosing who gets a gift keeps its footer under the picture instead of in an empty second embed', () => {
  const picture = { name: 'kitchen-1.png', buffer: Buffer.from('png') };
  const panel = buildGiftTargetPanel({ userId: '781000000000000009', recipe: { key: 'cabbage-salad', name: '涼拌白菜' }, picture });
  assert.equal(panel.embeds.length, 1);
  const embed = panel.embeds[0].toJSON();
  assert.equal(embed.image.url, 'attachment://kitchen-1.png');
  assert.match(embed.title, /涼拌白菜/u);
  assert.equal(embed.footer.text, '只有你看得到');
  assert.equal(panel.files.length, 1);
  const noted = buildGiftTargetPanel({ userId: '781000000000000009', recipe: { key: 'cabbage-salad', name: '涼拌白菜' }, notices: ['今天已送滿'], picture });
  assert.equal(noted.embeds.length, 2, 'a reminder is a field, so the fields embed stays');
});

test('an action plays as a GIF on the card, and the PNG of its last frame takes its place after it has played', async () => {
  const userId = await farmer({ plots: { 0: RIPE_PLOT, 1: { ...RIPE_PLOT, crop: 'tomato' } } });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });

  const harvested = await press(userId, idOf(panel, 'harvest'));
  assert.equal(harvested.result.ok, true);
  const card = lastCard(harvested);
  const [gif] = card.files;
  assert.match(gif.name, /^farm-harvest-\d+\.gif$/u);
  assert.equal(gif.attachment.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.equal(imageOf(card), `attachment://${gif.name}`);
  assert.deepEqual(card.attachments, [], 'the picture that was on the message is dropped');
  assert.equal(card.embeds.length, 2, 'the picture embed, then the one with the fields');
  assert.equal(card.embeds[0].toJSON().title, '🌾 小吉農場');
  assert.match(card.embeds[0].toJSON().description, /收成/u, 'what happened is above the picture');
  assert.equal(card.embeds[1].toJSON().title, undefined);
  assert.equal(card.embeds[1].toJSON().image, undefined);
  assert.ok(card.embeds[1].toJSON().fields.length >= 3 && card.embeds[1].toJSON().footer.text.length > 0);
  assert.ok(embedSize(card) <= 6000);
  assert.match(noticeOf(harvested), /收成/u);
  assert.equal(pendingSwapCount(), 1);
  assert.equal(harvested.edits.length, 0, 'nothing is swapped before the GIF has played');

  await flushSwaps();
  assert.equal(pendingSwapCount(), 0);
  assert.equal(harvested.edits.length, 1);
  const swapped = harvested.edits[0];
  const [png] = swapped.files;
  assert.match(png.name, /^farm-\d+\.png$/u);
  assert.equal(imageOf(swapped), `attachment://${png.name}`);
  assert.deepEqual(swapped.attachments, []);
  assert.deepEqual(swapped.components.map((row) => row.toJSON()), card.components.map((row) => row.toJSON()), 'the controls stay');
  assert.equal(swapped.embeds[0].toJSON().description, card.embeds[0].toJSON().description, 'so does the text');
  assert.deepEqual(decodePng(png.attachment).pixels, decodeGif(gif.attachment).frames.at(-1).pixels, 'the PNG is the last frame of the GIF');
});

test('a card without an action (opening, refreshing, the other card) is a still PNG and swaps nothing', async () => {
  const userId = await farmer();
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });
  for (const action of ['refresh', 'kitchen']) {
    const log = await press(userId, idOf(panel, action));
    const [file] = lastCard(log).files;
    assert.match(file.name, /\.png$/u, action);
    assert.equal(file.attachment.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(pendingSwapCount(), 0);
  }
});

test('a button pressed while an animation plays is never painted over by the swap of the older one', async () => {
  const userId = await farmer({ plots: { 0: RIPE_PLOT } });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });
  const harvested = await press(userId, idOf(panel, 'harvest'), { messageId: 'msg-same' });
  assert.equal(pendingSwapCount(), 1);
  const refreshed = await press(userId, idOf(panel, 'refresh'), { messageId: 'msg-same' });
  assert.equal(refreshed.result.ok, true);
  await flushSwaps();
  assert.equal(harvested.edits.length, 0, 'the older swap was outdated by the newer card');
  assert.equal(refreshed.edits.length, 0);
});

test('a swap that fails is only logged, and a picture that cannot be drawn leaves the card as text', async (t) => {
  const userId = await farmer({ plots: { 0: RIPE_PLOT } });
  const opened = await farm.viewFarm(GUILD_ID, userId);
  const panel = buildFarmPanel({ userId, state: opened.state, now: opened.time });
  const harvested = await press(userId, idOf(panel, 'harvest'), { messageId: 'msg-fail' });
  // The message is gone (Discord refuses the edit): nothing is thrown.
  harvested.edits.push = () => { throw new Error('unreachable'); };
  await flushSwaps();

  t.mock.method(pictures, 'stillPicture', () => { throw new Error('no canvas'); });
  t.mock.method(pictures, 'actionPicture', () => { throw new Error('no canvas'); });
  const again = await farmer({ plots: { 0: RIPE_PLOT } });
  const text = await press(again, `farm|1|harvest|${again}`);
  assert.equal(text.result.ok, true);
  assert.equal(lastCard(text).files, undefined, 'no picture');
  assert.equal(imageOf(lastCard(text)), undefined);
  assert.match(noticeOf(text), /收成/u, 'the card is the text it was');
  assert.equal(pendingSwapCount(), 0);
});

test('the kitchen plays its actions too: cooking is a GIF, and the dish is in the kitchen picture afterwards', async () => {
  const userId = await farmer({ crops: { cabbage: 3 } });
  const log = await press(userId, `farm|1|cook|${userId}`, { values: ['cabbage-salad'] });
  assert.equal(log.result.ok, true);
  const card = lastCard(log);
  assert.match(card.files[0].name, /^kitchen-cook-\d+\.gif$/u);
  assert.equal(pendingSwapCount(), 1);
  await flushSwaps();
  const [png] = log.edits[0].files;
  assert.match(png.name, /^kitchen-\d+\.png$/u);
  const after = await farm.viewFarm(GUILD_ID, userId);
  assert.deepEqual(decodePng(png.attachment).pixels, decodePng(pictures.stillPicture('kitchen', after.state, after.time).buffer).pixels,
    'the picture left on the message is the kitchen as it now is');
});

test('a slash shortcut plays the action as well, and swaps through the message it replied with', async () => {
  const farmCommand = require('../src/commands/farm');
  const userId = await farmer({ plots: { 0: RIPE_PLOT } });
  const replies = [];
  const edits = [];
  const interaction = {
    user: { id: userId }, guildId: GUILD_ID, inGuild: () => true, replied: false, deferred: false,
    options: { getSubcommand: () => 'harvest' },
    reply: async (payload) => { replies.push(payload); },
    fetchReply: async () => ({ id: 'reply-1' }),
    editReply: async (payload) => { edits.push(payload); },
  };
  await farmCommand.execute(interaction);
  assert.equal(replies[0].ephemeral, true);
  assert.match(replies[0].files[0].name, /\.gif$/u);
  assert.equal(replies[0].attachments, undefined, 'a first reply has no older attachments to drop');
  assert.equal(pendingSwapCount(), 1);
  await flushSwaps();
  assert.match(edits[0].files[0].name, /\.png$/u);
});

test('when Discord does not say which message a command replied with, the GIF stays and nothing is swapped later', async () => {
  const farmCommand = require('../src/commands/farm');
  const userId = await farmer({ plots: { 0: RIPE_PLOT } });
  const interaction = {
    user: { id: userId }, guildId: GUILD_ID, inGuild: () => true, replied: false, deferred: false,
    options: { getSubcommand: () => 'harvest' },
    reply: async () => {},
    fetchReply: async () => { throw new Error('Missing Access'); },
    editReply: async () => assert.fail('must not edit a message it cannot name'),
  };
  await farmCommand.execute(interaction);
  assert.equal(pendingSwapCount(), 0);
});
