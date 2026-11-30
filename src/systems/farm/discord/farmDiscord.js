'use strict';

// The farm's Discord side: the private farm card and kitchen card (opened by /farm view, /kitchen pantry and
// /board start), their buttons and selects, and the sentences that say what an action did. Every answer is private to
// the farmer, except a gift, which the receiver should see.

const farmService = require('../farmService');
const { FARM_RULES, getCrop, getRecipe } = require('../farmCatalog');
const { FarmError } = require('../farmRules');
const { SELECT_NONE, buffText, buildFarmPanel, formatDuration, parsePanelCustomId } = require('./farmPresenter');
const { buildGiftPickPanel, buildGiftTargetPanel, buildKitchenPanel } = require('./kitchenPresenter');
const { deliver } = require('./cardDelivery');
const pictures = require('../visual/farmPicture');
const { replyCoinError } = require('../../economy/coinPresentation');
const { replyEphemeral } = require('../../../utils/moderation');
const logger = require('../../../utils/logger');

function plotList(indexes) {
  return indexes.map((index) => `第 ${index + 1} 格`).join('、');
}

function witheredNotice(result) {
  if (!result?.withered?.length) return null;
  return `🥀 ${plotList(result.withered)}的作物超過 14 天沒澆水，已經枯死，那格地要休耕 14 天（化肥可以立刻解除）。`;
}

function plantNotice(result) {
  const speed = result.speedPercent ? `（加成快 ${result.speedPercent}%）` : '';
  return `🌱 在${plotList(result.plots)}種下${result.crop.name}，花了 ${result.cost} 吉幣，`
    + `${formatDuration(result.growMs)}後成熟${speed}。錢包剩 ${result.balance} 吉幣。`;
}

function waterNotice(result) {
  const boost = result.boosted.length
    ? `${plotList(result.boosted)}的作物剩餘時間少了 ${FARM_RULES.waterBoostPercent}%。`
    : '這批作物都澆過了，這次只重新計算 14 天的枯死期限。';
  return `💧 澆了 ${result.watered} 格作物。${boost}`;
}

function harvestNotice(result) {
  const parts = result.harvested.map((entry) => `${getCrop(entry.crop).name} x${entry.count}${entry.bonus ? '（豐收 +1）' : ''}`);
  const lines = [`🧺 收成：${parts.join('、')}。`];
  if (result.wasted.length) lines.push(`⚠️ ${plotList(result.wasted)}用滿 ${FARM_RULES.maxFertilizerPerPlot} 包化肥，收割後已經荒廢。`);
  if (result.skipped.length) lines.push(`${plotList(result.skipped)}的作物倉庫放不下，先留在田裡。`);
  return lines.join('\n');
}

function saleNotice(result) {
  const parts = result.sold.map((entry) => `${entry.name} x${entry.quantity}`).join('、');
  const lines = [`💰 賣出 ${parts}，得到 ${result.total} 吉幣。今天還能賣 ${result.capLeft} 吉幣。`];
  if (result.debtOffset > 0) lines.push(`其中 ${result.debtOffset} 吉幣先拿去抵還欠款。`);
  if (result.unsold > 0) lines.push(`還有 ${result.unsold} 個超過今天的出售額度，留到明天再賣。`);
  lines.push(`錢包：${result.balance} 吉幣。`);
  return lines.join('\n');
}

function fertilizeNotice(result) {
  const effect = result.effect === 'fallow-cleared' ? '休耕解除，可以播種了' : '作物立刻成熟了';
  const doom = result.doomed
    ? `這格地已經用滿 ${FARM_RULES.maxFertilizerPerPlot} 包化肥，下一次收割後就會荒廢。`
    : `這格地用了 ${result.fertilizer}/${FARM_RULES.maxFertilizerPerPlot} 包化肥。`;
  return `🧪 第 ${result.plot + 1} 格施了化肥（${result.cost} 吉幣）：${effect}。${doom}錢包剩 ${result.balance} 吉幣。`;
}

function expandNotice(result) {
  return `🚜 花 ${result.cost} 吉幣擴充了第 ${result.plot + 1} 格土地。錢包剩 ${result.balance} 吉幣。`;
}

function reclaimNotice(result) {
  return `⛏️ 花 ${result.cost} 吉幣重新開墾了第 ${result.plot + 1} 格，化肥次數歸零。錢包剩 ${result.balance} 吉幣。`;
}

function cookNotice(result) {
  return [
    `🍳 做好了 ${result.quantity} 份${result.recipe.name}！`,
    result.firstTime ? `📖 第一次做出${result.recipe.name}，已記入料理圖鑑。` : null,
  ].filter(Boolean).join('\n');
}

function eatNotice(result) {
  return `😋 吃了${result.source === 'gift' ? '別人送的' : '自己做的'}${result.recipe.name}：${buffText(result.recipe.buff)}。`;
}

async function replyFarmError(interaction, error) {
  if (error instanceof FarmError) {
    const payload = { content: error.message, allowedMentions: { parse: [] } };
    if (interaction.deferred && !interaction.replied) await interaction.editReply(payload);
    else await replyEphemeral(interaction, payload);
    return { ok: false, code: error.code };
  }
  await replyCoinError(interaction, error, '農場資料暫時讀不到，請稍後再試。');
  return { ok: false, code: error?.code || 'FARM_FAILED' };
}

function requireGuild(interaction) {
  if (!interaction.inGuild?.() || !interaction.guildId) {
    throw new FarmError('FARM_GUILD_ONLY', '農場與廚房只能在伺服器裡使用。');
  }
}

// How a card for `view` is built, with `picture` as its image (null: the text alone).
function buildView(view, common, recipe) {
  if (view === 'kitchen') return buildKitchenPanel(common);
  if (view === 'giftpick') return buildGiftPickPanel(common);
  if (view === 'giftto') return buildGiftTargetPanel({ ...common, recipe });
  return buildFarmPanel(common);
}

// What an action plays as a picture: the scene, the animation and what the animation needs of the action's result.
function animationFor(kind, result) {
  const plot = { plot: result.plot };
  const specs = {
    water: ['farm', 'water', {}],
    plant: ['farm', 'plant', { plots: result.plots }],
    harvest: ['farm', 'harvest', { harvested: result.harvested }],
    'crop-sell': ['farm', 'sell', { sold: result.sold, total: result.total }],
    fertilize: ['farm', 'fertilize', plot],
    expand: ['farm', 'expand', plot],
    reclaim: ['farm', 'reclaim', plot],
    cook: ['kitchen', 'cook', {
      recipe: result.recipe?.key,
      quantity: result.quantity,
      ingredients: Object.entries(result.recipe?.ingredients ?? {}).map(([crop, count]) => ({ crop, count: count * result.quantity })),
    }],
    eat: ['kitchen', 'eat', { recipe: result.recipe?.key }],
    'dish-sell': ['kitchen', 'sell', { sold: result.sold, total: result.total }],
    gift: ['kitchen', 'gift', { recipe: result.recipe?.key }],
  };
  const [scene, name, details] = specs[kind];
  return { scene, kind: name, details };
}

// The card to send: the view with its picture, and, for an action that plays, the GIF first and the still of its last
// frame to swap in afterwards. A picture that cannot be made leaves the card as text, never an error.
function buildCard(userId, { view, result, notice, recipe, animation }) {
  const scene = view === 'farm' ? 'farm' : 'kitchen';
  const common = { userId, state: result.state, now: result.time, notices: [witheredNotice(result), notice] };
  try {
    if (animation && animation.scene === scene && result.before) {
      const played = pictures.actionPicture(scene, animation.kind, { before: result.before, after: result.state, now: result.time, ...animation.details });
      return {
        payload: buildView(view, { ...common, picture: played.gif }, recipe),
        swap: { payload: buildView(view, { ...common, picture: played.png }, recipe), delayMs: played.playMs },
      };
    }
    return { payload: buildView(view, { ...common, picture: pictures.stillPicture(scene, result.state, result.time) }, recipe), swap: null };
  } catch (error) {
    logger.warn(`[FARM_PICTURE] render failed: ${String(error?.message || error).slice(0, 120)}`);
    return { payload: buildView(view, { ...common, picture: null }, recipe), swap: null };
  }
}

// Answers with the farm card; notices go above the plots. `animation` (see animationFor) plays the action first.
async function sendFarmPanel(interaction, result, notices = [], animation = null) {
  return deliver(interaction, buildCard(interaction.user.id, { view: 'farm', result, notice: notices.filter(Boolean).join('\n'), animation }), 'reply');
}

async function openFarmPanel(interaction) {
  try {
    requireGuild(interaction);
    const result = await farmService.viewFarm(interaction.guildId, interaction.user.id);
    await sendFarmPanel(interaction, result);
    return { ok: true };
  } catch (error) {
    return replyFarmError(interaction, error);
  }
}

// Answers with the kitchen card; notices go above the lists.
async function sendKitchenPanel(interaction, result, notices = [], animation = null) {
  return deliver(interaction, buildCard(interaction.user.id, { view: 'kitchen', result, notice: notices.filter(Boolean).join('\n'), animation }), 'reply');
}

async function openKitchenPanel(interaction) {
  try {
    requireGuild(interaction);
    const result = await farmService.viewFarm(interaction.guildId, interaction.user.id);
    await sendKitchenPanel(interaction, result);
    return { ok: true };
  } catch (error) {
    return replyFarmError(interaction, error);
  }
}

function selectedValue(interaction) {
  const value = interaction.values?.[0];
  if (!value || value === SELECT_NONE) throw new FarmError('FARM_NO_SELECTION', '請先在選單裡選一個項目。');
  return String(value);
}

function selectedRecipe(interaction) {
  const recipe = getRecipe(selectedValue(interaction));
  if (!recipe) throw new FarmError('FARM_UNKNOWN_RECIPE', '小吉的食譜裡沒有這道料理。');
  return recipe;
}

// "fertilize:3", "reclaim:2" or "expand", as the land menu of the farm card gives them.
async function landAction(guildId, userId, value) {
  const [kind, plotText] = value.split(':');
  const plot = Number(plotText);
  if (kind === 'expand') {
    const result = await farmService.expand(guildId, userId);
    return { view: 'farm', result, notice: expandNotice(result), animation: animationFor('expand', result) };
  }
  if (!Number.isInteger(plot) || plot < 1 || plot > FARM_RULES.maxPlots) {
    throw new FarmError('FARM_NO_SELECTION', '請先在選單裡選一個項目。');
  }
  if (kind === 'fertilize') {
    const result = await farmService.fertilize(guildId, userId, { plot });
    return { view: 'farm', result, notice: fertilizeNotice(result), animation: animationFor('fertilize', result) };
  }
  if (kind === 'reclaim') {
    const result = await farmService.reclaim(guildId, userId, { plot });
    return { view: 'farm', result, notice: reclaimNotice(result), animation: animationFor('reclaim', result) };
  }
  throw new FarmError('FARM_NO_SELECTION', '請先在選單裡選一個項目。');
}

// The public line for a gift made from the card. The channel may refuse it; the card says so, and the receiver finds
// the dish in the kitchen either way.
async function announceGift(interaction, receiverId, result) {
  try {
    await interaction.channel.send({
      content: `🎁 ${interaction.user} 送給 <@${receiverId}> ${result.quantity} 份${result.recipe.name}！`
        + '收到的料理可以在 /kitchen pantry 的卡片裡吃掉，得到農場加成（不能轉賣）。',
      allowedMentions: { users: [receiverId] },
    });
    return true;
  } catch (_error) {
    return false;
  }
}

async function giftFromCard({ interaction, guildId, userId, parsed }) {
  const receiverId = selectedValue(interaction);
  const receiver = interaction.users?.get?.(receiverId) || interaction.members?.get?.(receiverId)?.user || null;
  if (receiver?.bot) throw new FarmError('FARM_GIFT_BOT', '料理只能送給真人成員。');
  const result = await farmService.gift(guildId, userId, { receiverId, recipe: parsed.recipe, quantity: 1 });
  const announced = await announceGift(interaction, receiverId, result);
  const notice = `🎁 送了 1 份${result.recipe.name}給 <@${receiverId}>，今天還能送 ${result.giftsLeft} 道。`
    + (announced ? '' : '\n頻道沒有通知到對方；他可以在 /kitchen pantry 的卡片看到這份禮物。');
  return { view: 'kitchen', result, notice, animation: animationFor('gift', result) };
}

// What each control does: it returns the view to draw next, the result that view shows and the notice above it.
const PANEL_HANDLERS = Object.freeze({
  water: async ({ guildId, userId }) => {
    const result = await farmService.water(guildId, userId);
    return { view: 'farm', result, notice: waterNotice(result), animation: animationFor('water', result) };
  },
  harvest: async ({ guildId, userId }) => {
    const result = await farmService.harvest(guildId, userId);
    return { view: 'farm', result, notice: harvestNotice(result), animation: animationFor('harvest', result) };
  },
  sell: async ({ guildId, userId }) => {
    const result = await farmService.sell(guildId, userId, { kind: 'crop' });
    return { view: 'farm', result, notice: saleNotice(result), animation: animationFor('crop-sell', result) };
  },
  refresh: async ({ guildId, userId }) => ({ view: 'farm', result: await farmService.viewFarm(guildId, userId), notice: null }),
  farm: async ({ guildId, userId }) => ({ view: 'farm', result: await farmService.viewFarm(guildId, userId), notice: null }),
  plant: async ({ interaction, guildId, userId }) => {
    const result = await farmService.plant(guildId, userId, { crop: selectedValue(interaction) });
    return { view: 'farm', result, notice: plantNotice(result), animation: animationFor('plant', result) };
  },
  land: async ({ interaction, guildId, userId }) => landAction(guildId, userId, selectedValue(interaction)),
  kitchen: async ({ guildId, userId }) => ({ view: 'kitchen', result: await farmService.viewFarm(guildId, userId), notice: null }),
  krefresh: async ({ guildId, userId }) => ({ view: 'kitchen', result: await farmService.viewFarm(guildId, userId), notice: null }),
  cook: async ({ interaction, guildId, userId }) => {
    const result = await farmService.cook(guildId, userId, { recipe: selectedRecipe(interaction).key, quantity: 1 });
    return { view: 'kitchen', result, notice: cookNotice(result), animation: animationFor('cook', result) };
  },
  eat: async ({ interaction, guildId, userId }) => {
    const result = await farmService.eat(guildId, userId, { recipe: selectedRecipe(interaction).key });
    return { view: 'kitchen', result, notice: eatNotice(result), animation: animationFor('eat', result) };
  },
  selldish: async ({ interaction, guildId, userId }) => {
    const result = await farmService.sell(guildId, userId, { kind: 'dish', key: selectedRecipe(interaction).key });
    return { view: 'kitchen', result, notice: saleNotice(result), animation: animationFor('dish-sell', result) };
  },
  selldishes: async ({ guildId, userId }) => {
    const result = await farmService.sell(guildId, userId, { kind: 'dish' });
    return { view: 'kitchen', result, notice: saleNotice(result), animation: animationFor('dish-sell', result) };
  },
  giftmenu: async ({ guildId, userId }) => ({ view: 'giftpick', result: await farmService.viewFarm(guildId, userId), notice: null }),
  giftpick: async ({ interaction, guildId, userId }) => ({
    view: 'giftto', recipe: selectedRecipe(interaction), result: await farmService.viewFarm(guildId, userId), notice: null,
  }),
  giftto: giftFromCard,
});

// A button or select of the farm or kitchen card. Only the farmer whose card it is may use it; the card is updated in
// place, and a refused action is answered privately, leaving the card as it was.
async function handleFarmComponent(interaction) {
  const parsed = parsePanelCustomId(interaction.customId);
  if (!parsed) {
    await replyEphemeral(interaction, '這個農場按鈕已經過期，請用 /farm view 重新打開農場。');
    return { ok: false, code: 'FARM_STALE_CONTROL' };
  }
  if (parsed.ownerId !== interaction.user.id) {
    await replyEphemeral(interaction, '只有這個農場的主人可以使用這些按鈕，請用 /farm view 打開你自己的農場。');
    return { ok: false, code: 'FARM_NOT_OWNER' };
  }
  try {
    requireGuild(interaction);
    const outcome = await PANEL_HANDLERS[parsed.action]({
      interaction, parsed, guildId: interaction.guildId, userId: interaction.user.id,
    });
    await deliver(interaction, buildCard(interaction.user.id, outcome), 'update');
    return { ok: true, action: parsed.action };
  } catch (error) {
    return replyFarmError(interaction, error);
  }
}

module.exports = {
  animationFor,
  cookNotice,
  eatNotice,
  expandNotice,
  fertilizeNotice,
  handleFarmComponent,
  harvestNotice,
  openFarmPanel,
  openKitchenPanel,
  plantNotice,
  reclaimNotice,
  replyFarmError,
  requireGuild,
  saleNotice,
  sendFarmPanel,
  sendKitchenPanel,
  waterNotice,
  witheredNotice,
};
