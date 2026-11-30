'use strict';

// What the farm and the kitchen show in Discord: the farm card (an embed with buttons and selects) and the kitchen's
// text lists. Only embeds, text and components; the commands and the component handler decide when to send them.
// The kitchen card is in kitchenPresenter.js and shares the custom IDs below.

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } = require('discord.js');
const { CROPS, FARM_RULES, RECIPES, getCrop, getRecipe } = require('../farmCatalog');
const { plotStatus } = require('../farmRules');

const CUSTOM_ID_PREFIX = 'farm|1|';
// Every control of the farm and kitchen cards. 'giftto' carries the dish as a fifth part of its custom ID.
const PANEL_ACTIONS = Object.freeze([
  'water', 'harvest', 'sell', 'refresh', 'kitchen', 'farm', 'krefresh', 'giftmenu', 'selldishes',
  'plant', 'land', 'cook', 'eat', 'selldish', 'giftpick', 'giftto',
]);
const FARM_COLOR = 0x5aa469;
const FIELD_LIMIT = 1024;
const SELECT_NONE = 'none';

function stamp(ms, style = 'R') {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小時 ${rest} 分鐘` : `${hours} 小時`;
}

function countsLine(counts, lookup, empty) {
  const parts = Object.entries(counts).map(([key, count]) => `${lookup(key).name} x${count}`);
  return parts.length ? parts.join('、') : empty;
}

const PLOT_ICONS = Object.freeze({ wasted: '🏜️', fallow: '💤', empty: '⬜', ready: '🌾', growing: '🌱' });

function plotLine(plot, index, now) {
  const status = plotStatus(plot, now);
  const fertilizer = plot.fertilizer > 0
    ? `｜化肥 ${plot.fertilizer}/${FARM_RULES.maxFertilizerPerPlot}${plot.fertilizer >= FARM_RULES.maxFertilizerPerPlot && !plot.wasted ? '（下次收割後荒廢）' : ''}`
    : '';
  const head = `${PLOT_ICONS[status]} 第 ${index + 1} 格`;
  if (status === 'wasted') return `${head}｜荒廢，用「土地管理」花 ${FARM_RULES.reclaimPrice} 吉幣重新開墾`;
  if (status === 'fallow') return `${head}｜休耕中，${stamp(plot.fallowUntil)}可再播種（化肥可立刻解除）${fertilizer}`;
  if (status === 'empty') return `${head}｜空地${fertilizer}`;
  const crop = getCrop(plot.crop);
  if (status === 'ready') return `${head}｜${crop.name}成熟了，可以收成${fertilizer}`;
  return `${head}｜${crop.name}成長中，${stamp(plot.readyAt)}成熟${plot.boosted ? '（已澆水加速）' : '（澆水可加速）'}${fertilizer}`;
}

function buffLines(state, now) {
  const lines = [];
  if (state.buffs.speed && state.buffs.speed.until > now) {
    lines.push(`成長加速 ${state.buffs.speed.percent}%：${stamp(state.buffs.speed.until)}前種下的作物都適用`);
  }
  if (state.buffs.bounty > 0) lines.push(`豐收：接下來 ${state.buffs.bounty} 格收成各多 1 個`);
  return lines;
}

function witherLine(state) {
  const watered = state.plots.filter((plot) => plot.crop && !plot.wasted).map((plot) => plot.wateredAt);
  if (!watered.length) return null;
  return `記得澆水：最久沒澆的作物會在 ${stamp(Math.min(...watered) + FARM_RULES.witherAfterMs)}枯死`;
}

// An embed field value is cut at Discord's limit, never beyond it.
function fieldValue(lines) {
  const text = lines.join('\n') || '—';
  return text.length <= FIELD_LIMIT ? text : `${text.slice(0, FIELD_LIMIT - 1)}…`;
}

// A card with a picture: the picture is an attachment (a PNG, or the GIF of an action that is playing) that an embed shows
// as its image. The title, the line that says what happened and the picture come first, in one embed; the fields and the
// footer follow in a second one, so the picture is the first thing on the card. Without a picture the card is the text alone.
function withPicture(payload, picture) {
  if (!picture) return payload;
  const [info] = payload.embeds;
  const data = info.toJSON();
  const head = new EmbedBuilder().setColor(data.color).setImage(`attachment://${picture.name}`);
  if (data.title) head.setTitle(data.title);
  if (data.description) head.setDescription(data.description);
  const files = [{ attachment: picture.buffer, name: picture.name }];
  // A panel with no fields (choosing who gets a gift) has nothing for a second embed: its footer goes under the picture.
  if (!data.fields?.length) {
    if (data.footer) head.setFooter({ text: data.footer.text, iconURL: data.footer.icon_url });
    return { ...payload, embeds: [head], files };
  }
  info.setTitle(null).setDescription(null);
  return { ...payload, embeds: [head, info], files };
}

function customId(action, userId, extra = null) {
  return `${CUSTOM_ID_PREFIX}${action}|${userId}${extra ? `|${extra}` : ''}`;
}

function navButton(action, userId, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder().setCustomId(customId(action, userId)).setLabel(label).setStyle(style).setDisabled(disabled);
}

// A select with nothing to choose stays on the card, disabled, with its one placeholder option.
function selectMenu({ action, userId, placeholder, options, emptyText }) {
  const menu = new StringSelectMenuBuilder().setCustomId(customId(action, userId)).setPlaceholder(placeholder);
  if (options.length) return menu.addOptions(options.slice(0, 25));
  return menu.setDisabled(true).addOptions([{ label: emptyText, value: SELECT_NONE }]);
}

function plantOptions() {
  return CROPS.map((crop) => ({
    label: `${crop.name}（${crop.seedPrice} 吉幣）`,
    description: `${formatDuration(crop.growMs)}成熟｜每格 ${crop.yieldCount} 個｜每個賣 ${crop.salePrice} 吉幣`,
    value: crop.key,
  }));
}

// The land menu: fertilize a fallow or growing plot, reclaim a wasted one, or buy the next plot. A value is
// "fertilize:<plot number>", "reclaim:<plot number>" or "expand".
function landOptions(state, now) {
  const options = [];
  state.plots.forEach((plot, index) => {
    const status = plotStatus(plot, now);
    if (status === 'wasted') {
      options.push({ label: `開墾第 ${index + 1} 格（${FARM_RULES.reclaimPrice} 吉幣）`,
        description: '荒廢的地重新變成空地，化肥次數歸零', value: `reclaim:${index + 1}` });
    } else if ((status === 'fallow' || status === 'growing') && plot.fertilizer < FARM_RULES.maxFertilizerPerPlot) {
      options.push({ label: `第 ${index + 1} 格施化肥（${FARM_RULES.fertilizerPrice} 吉幣）`,
        description: status === 'fallow' ? '立刻解除休耕' : '作物立刻成熟', value: `fertilize:${index + 1}` });
    }
  });
  if (state.plots.length < FARM_RULES.maxPlots) {
    const cost = FARM_RULES.expansionPrices[state.plots.length - FARM_RULES.startingPlots];
    options.push({ label: `擴充第 ${state.plots.length + 1} 格土地（${cost} 吉幣）`,
      description: `農場最多 ${FARM_RULES.maxPlots} 格`, value: 'expand' });
  }
  return options;
}

// The controls stay usable whatever the farm holds; one that has nothing to do answers why privately.
function panelComponents(userId, state, now) {
  return [
    new ActionRowBuilder().addComponents(
      navButton('water', userId, '澆水', ButtonStyle.Primary),
      navButton('harvest', userId, '全部收成', ButtonStyle.Success),
      navButton('sell', userId, '全部出售'),
      navButton('refresh', userId, '重新整理'),
      navButton('kitchen', userId, '🍳 前往廚房'),
    ),
    new ActionRowBuilder().addComponents(selectMenu({ action: 'plant', userId, options: plantOptions(),
      placeholder: '播種：選一種作物，種滿所有空地', emptyText: '沒有可播種的作物' })),
    new ActionRowBuilder().addComponents(selectMenu({ action: 'land', userId, options: landOptions(state, now),
      placeholder: '土地管理：施化肥、開墾、擴充', emptyText: '目前沒有可做的土地管理' })),
  ];
}

// The farm card: the notice lines (what the last action did) on top, then the plots, the barn and the day's sales.
function buildFarmPanel({ userId, state, now, notices = [], picture = null }) {
  const embed = new EmbedBuilder()
    .setColor(FARM_COLOR)
    .setTitle('🌾 小吉農場')
    .addFields(
      { name: `田地（${state.plots.length}/${FARM_RULES.maxPlots} 格）`,
        value: fieldValue(state.plots.map((plot, index) => plotLine(plot, index, now))) },
      { name: '倉庫', value: fieldValue([countsLine(state.crops, getCrop, '空的')]) },
    );
  const noticeText = notices.filter(Boolean).join('\n');
  if (noticeText) embed.setDescription(noticeText.length <= 2000 ? noticeText : `${noticeText.slice(0, 1999)}…`);
  const buffs = buffLines(state, now);
  const wither = witherLine(state);
  if (buffs.length || wither) embed.addFields({ name: '加成與提醒', value: fieldValue([...buffs, wither].filter(Boolean)) });
  embed.addFields({ name: '今天已出售', value: `${state.daily.sold}/${FARM_RULES.dailySaleCap} 吉幣`, inline: true });
  embed.setFooter({ text: '只有你看得到｜作物種類與價格見 /farm shop' });
  return withPicture({
    embeds: [embed],
    components: panelComponents(userId, state, now),
    allowedMentions: { parse: [] },
  }, picture);
}

// {action, ownerId} for a control of the cards, plus {recipe} for 'giftto' (the dish chosen before the receiver).
function parsePanelCustomId(customIdText) {
  const text = String(customIdText || '');
  if (!text.startsWith(CUSTOM_ID_PREFIX)) return null;
  const [action, ownerId, ...rest] = text.slice(CUSTOM_ID_PREFIX.length).split('|');
  if (!PANEL_ACTIONS.includes(action) || !/^\d{1,30}$/u.test(ownerId || '')) return null;
  if (action === 'giftto') {
    if (rest.length !== 1 || !getRecipe(rest[0])) return null;
    return { action, ownerId, recipe: rest[0] };
  }
  if (rest.length) return null;
  return { action, ownerId };
}

function seedShopText() {
  const lines = ['**小吉種子行**（種子價｜成長時間｜每格收成｜每個賣價）'];
  for (const crop of CROPS) {
    lines.push(`${crop.name}：${crop.seedPrice} 吉幣｜${formatDuration(crop.growMs)}｜${crop.yieldCount} 個｜${crop.salePrice} 吉幣`);
  }
  lines.push(
    '',
    `土地：起始 ${FARM_RULES.startingPlots} 格，/farm expand 擴充第 5～8 格分別 ${FARM_RULES.expansionPrices.join('、')} 吉幣。`,
    `澆水：/farm water 一次澆整塊田；成長中的作物每批第一次澆水，剩餘時間少 ${FARM_RULES.waterBoostPercent}%。`,
    '超過 14 天沒澆水，作物會枯死，那格地休耕 14 天。',
    `化肥：${FARM_RULES.fertilizerPrice} 吉幣一包，用在休耕的地可立刻解除休耕，用在成長中的作物可立刻成熟；`
      + `每格最多 ${FARM_RULES.maxFertilizerPerPlot} 包，用滿後那格下一次收割就會荒廢，重新開墾要 ${FARM_RULES.reclaimPrice} 吉幣。`,
    `出售：作物與料理每人每天（台灣日期）合計最多賣 ${FARM_RULES.dailySaleCap} 吉幣。`,
  );
  return lines.join('\n');
}

function buffText(buff) {
  if (buff.kind === 'speed') return `之後 ${formatDuration(buff.durationMs)}內種下的作物快 ${buff.percent}%`;
  return `接下來 ${buff.plots} 格收成各多 1 個`;
}

function ingredientsText(recipe) {
  return Object.entries(recipe.ingredients).map(([key, count]) => `${getCrop(key).name} x${count}`).join('、');
}

function recipesText() {
  const lines = ['**小吉廚房食譜**（材料｜賣價｜吃掉的加成）'];
  for (const recipe of RECIPES) {
    lines.push(`${recipe.name}：${ingredientsText(recipe)}｜${recipe.salePrice} 吉幣｜${buffText(recipe.buff)}`);
  }
  lines.push('', `料理可以賣（與作物合計每天最多 ${FARM_RULES.dailySaleCap} 吉幣）、自己吃，或每天送別人最多 ${FARM_RULES.dailyGiftCap} 道；收到的料理只能吃。`);
  return lines.join('\n');
}

function collectionText(state) {
  const found = RECIPES.filter((recipe) => state.collection[recipe.key]);
  const lines = [`**料理圖鑑**（${found.length}/${RECIPES.length}）`];
  for (const recipe of RECIPES) {
    const entry = state.collection[recipe.key];
    lines.push(entry
      ? `${recipe.name}：${stamp(entry.firstAt, 'D')}第一次做出，共做了 ${entry.count} 份`
      : `？？？：還沒做過（材料：${ingredientsText(recipe)}）`);
  }
  return lines.join('\n');
}

module.exports = {
  CUSTOM_ID_PREFIX,
  SELECT_NONE,
  buffLines,
  buffText,
  buildFarmPanel,
  collectionText,
  countsLine,
  customId,
  fieldValue,
  formatDuration,
  ingredientsText,
  navButton,
  parsePanelCustomId,
  recipesText,
  seedShopText,
  selectMenu,
  stamp,
  withPicture,
};
