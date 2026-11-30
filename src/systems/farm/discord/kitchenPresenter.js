'use strict';

// The kitchen card: one embed with the dishes, the barn and the day's limits, and the controls that cook, eat, sell
// and gift. The gift takes two more views (the dish, then the receiver) on the same message. Custom IDs and the
// shared builders come from farmPresenter.js.

const { ActionRowBuilder, ButtonStyle, EmbedBuilder, UserSelectMenuBuilder } = require('discord.js');
const { FARM_RULES, RECIPES, getCrop, getRecipe } = require('../farmCatalog');
const {
  buffLines, buffText, countsLine, customId, fieldValue, ingredientsText, navButton, selectMenu, withPicture,
} = require('./farmPresenter');

const KITCHEN_COLOR = 0xe8943a;

function clip(text, limit = 100) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function noticeDescription(embed, notices) {
  const text = notices.filter(Boolean).join('\n');
  if (text) embed.setDescription(text.length <= 2000 ? text : `${text.slice(0, 1999)}…`);
}

function ownDishes(state) {
  return RECIPES.filter((recipe) => (state.dishes[recipe.key] || 0) > 0);
}

function eatableDishes(state) {
  return RECIPES.filter((recipe) => (state.dishes[recipe.key] || 0) + (state.gifts[recipe.key] || 0) > 0);
}

function cookOptions() {
  return RECIPES.map((recipe) => ({
    label: `做 ${recipe.name}`,
    description: clip(`材料：${ingredientsText(recipe)}｜賣 ${recipe.salePrice} 吉幣`),
    value: recipe.key,
  }));
}

function eatOptions(state) {
  return eatableDishes(state).map((recipe) => ({
    label: `吃 ${recipe.name}`,
    description: clip(`自己做的 ${state.dishes[recipe.key] || 0}｜收到的 ${state.gifts[recipe.key] || 0}｜${buffText(recipe.buff)}`),
    value: recipe.key,
  }));
}

function sellOptions(state) {
  return ownDishes(state).map((recipe) => {
    const count = state.dishes[recipe.key];
    return {
      label: `賣 ${recipe.name}（每份 ${recipe.salePrice} 吉幣）`,
      description: `賣掉全部 ${count} 份，合計 ${count * recipe.salePrice} 吉幣`,
      value: recipe.key,
    };
  });
}

function giftOptions(state) {
  return ownDishes(state).map((recipe) => ({
    label: `送 ${recipe.name}`,
    description: `你有 ${state.dishes[recipe.key]} 份自己做的`,
    value: recipe.key,
  }));
}

function collectionLine(state) {
  const found = RECIPES.filter((recipe) => state.collection[recipe.key]);
  return `${found.length}/${RECIPES.length}${found.length ? `：${found.map((recipe) => recipe.name).join('、')}` : ''}`;
}

function buildKitchenPanel({ userId, state, now, notices = [], picture = null }) {
  const embed = new EmbedBuilder()
    .setColor(KITCHEN_COLOR)
    .setTitle('🍳 小吉廚房')
    .addFields(
      { name: '自己做的料理', value: fieldValue([countsLine(state.dishes, getRecipe, '沒有')]) },
      { name: '收到的料理（只能吃）', value: fieldValue([countsLine(state.gifts, getRecipe, '沒有')]) },
      { name: '倉庫的作物', value: fieldValue([countsLine(state.crops, getCrop, '沒有')]) },
    );
  noticeDescription(embed, notices);
  const buffs = buffLines(state, now);
  embed.addFields(
    { name: '目前加成', value: fieldValue(buffs.length ? buffs : ['沒有']) },
    { name: '今天', value: `已出售 ${state.daily.sold}/${FARM_RULES.dailySaleCap} 吉幣｜已送出 ${state.daily.gifted}/${FARM_RULES.dailyGiftCap} 道料理`, inline: true },
    { name: '料理圖鑑', value: fieldValue([collectionLine(state)]), inline: true },
  );
  embed.setFooter({ text: '只有你看得到｜完整食譜見 /kitchen recipes' });
  const hasDishes = ownDishes(state).length > 0;
  return withPicture({
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(selectMenu({ action: 'cook', userId, options: cookOptions(),
        placeholder: '做料理：選一道，做 1 份', emptyText: '沒有可做的料理' })),
      new ActionRowBuilder().addComponents(selectMenu({ action: 'eat', userId, options: eatOptions(state),
        placeholder: '吃料理：得到農場加成', emptyText: '沒有可吃的料理' })),
      new ActionRowBuilder().addComponents(selectMenu({ action: 'selldish', userId, options: sellOptions(state),
        placeholder: '賣料理：整道賣給小吉', emptyText: '沒有可賣的料理' })),
      new ActionRowBuilder().addComponents(
        navButton('farm', userId, '🌾 回農場'),
        navButton('giftmenu', userId, '🎁 送禮', ButtonStyle.Primary, !hasDishes),
        navButton('selldishes', userId, '全部賣料理', ButtonStyle.Secondary, !hasDishes),
        navButton('krefresh', userId, '重新整理'),
      ),
    ],
    allowedMentions: { parse: [] },
  }, picture);
}

function backRow(userId) {
  return new ActionRowBuilder().addComponents(navButton('kitchen', userId, '↩ 返回廚房'));
}

// Gift, step one: which of the own dishes.
function buildGiftPickPanel({ userId, state, notices = [], picture = null }) {
  const embed = new EmbedBuilder()
    .setColor(KITCHEN_COLOR)
    .setTitle('🎁 送禮：選料理')
    .setFooter({ text: '只有你看得到' })
    .addFields({
      name: '規則',
      value: `選一道自己做的料理，再選收禮的人。每天最多送 ${FARM_RULES.dailyGiftCap} 道，今天已送出 ${state.daily.gifted} 道；收到的料理只能吃，不能再送。`,
    });
  noticeDescription(embed, notices);
  return withPicture({
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(selectMenu({ action: 'giftpick', userId, options: giftOptions(state),
        placeholder: '選一道要送的料理', emptyText: '你沒有自己做的料理' })),
      backRow(userId),
    ],
    allowedMentions: { parse: [] },
  }, picture);
}

// Gift, step two: who gets one portion of the dish chosen in step one.
function buildGiftTargetPanel({ userId, recipe, notices = [], picture = null }) {
  const embed = new EmbedBuilder()
    .setColor(KITCHEN_COLOR)
    .setTitle(`🎁 送禮：把 1 份${recipe.name}送給誰？`)
    .setDescription('選一位真人成員；對方會在他的廚房收到，只能吃，不能轉賣或轉送。要一次送多份請用 /kitchen gift。')
    .setFooter({ text: '只有你看得到' });
  const extra = notices.filter(Boolean).join('\n');
  if (extra) embed.addFields({ name: '提醒', value: fieldValue([extra]) });
  return withPicture({
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
        .setCustomId(customId('giftto', userId, recipe.key)).setPlaceholder('選擇收禮的人').setMinValues(1).setMaxValues(1)),
      backRow(userId),
    ],
    allowedMentions: { parse: [] },
  }, picture);
}

module.exports = {
  buildGiftPickPanel,
  buildGiftTargetPanel,
  buildKitchenPanel,
};
