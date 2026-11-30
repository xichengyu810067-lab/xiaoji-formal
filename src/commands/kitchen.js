const { SlashCommandBuilder } = require('discord.js');
const farmService = require('../systems/farm/farmService');
const { FARM_RULES, RECIPE_CHOICES } = require('../systems/farm/farmCatalog');
const { FarmError } = require('../systems/farm/farmRules');
const {
  animationFor, cookNotice, eatNotice, openKitchenPanel, replyFarmError, requireGuild, saleNotice, sendKitchenPanel,
} = require('../systems/farm/discord/farmDiscord');
const { collectionText, recipesText } = require('../systems/farm/discord/farmPresenter');
const { replyEphemeral } = require('../utils/moderation');

const dishOption = (option, description, required) => option
  .setName('dish').setDescription(description).setRequired(required).addChoices(...RECIPE_CHOICES);

const data = new SlashCommandBuilder()
  .setName('kitchen')
  .setDescription('小吉廚房：用農場作物做料理、出售、品嚐或送人')
  .setDMPermission(false)
  .addSubcommand((subcommand) => subcommand.setName('recipes').setDescription('查看食譜、賣價與吃掉的加成'))
  .addSubcommand((subcommand) => subcommand
    .setName('cook')
    .setDescription('用倉庫的作物做料理')
    .addStringOption((option) => option
      .setName('recipe').setDescription('要做的料理').setRequired(true).addChoices(...RECIPE_CHOICES))
    .addIntegerOption((option) => option
      .setName('quantity').setDescription('份數；未填時做 1 份').setMinValue(1).setMaxValue(FARM_RULES.maxActionQuantity)))
  .addSubcommand((subcommand) => subcommand.setName('pantry').setDescription('打開你的廚房卡片：料理、作物、加成與按鈕'))
  .addSubcommand((subcommand) => subcommand
    .setName('eat')
    .setDescription('吃一道料理，得到農場加成；收到的禮物會先吃')
    .addStringOption((option) => dishOption(option, '要吃的料理', true)))
  .addSubcommand((subcommand) => subcommand
    .setName('gift')
    .setDescription(`把自己做的料理送給別人（每天最多 ${FARM_RULES.dailyGiftCap} 道，收到的只能吃）`)
    .addUserOption((option) => option.setName('user').setDescription('收禮的人').setRequired(true))
    .addStringOption((option) => dishOption(option, '要送的料理', true))
    .addIntegerOption((option) => option
      .setName('quantity').setDescription('份數；未填時送 1 份').setMinValue(1).setMaxValue(FARM_RULES.dailyGiftCap)))
  .addSubcommand((subcommand) => subcommand
    .setName('sell')
    .setDescription('把自己做的料理賣給小吉；未指定料理時全部出售')
    .addStringOption((option) => dishOption(option, '要賣的料理', false))
    .addIntegerOption((option) => option
      .setName('quantity').setDescription('出售數量；未填時賣掉這道料理全部')
      .setMinValue(1).setMaxValue(FARM_RULES.maxActionQuantity)))
  .addSubcommand((subcommand) => subcommand.setName('collection').setDescription('查看你的料理圖鑑'));

function privateReply(interaction, lines) {
  return replyEphemeral(interaction, { content: lines.filter(Boolean).join('\n'), allowedMentions: { parse: [] } });
}

module.exports = {
  data,

  async execute(interaction) {
    const action = interaction.options.getSubcommand();
    try {
      if (action === 'recipes') return privateReply(interaction, [recipesText()]);
      requireGuild(interaction);
      const { guildId } = interaction;
      const userId = interaction.user.id;
      if (action === 'pantry') return openKitchenPanel(interaction);
      if (action === 'collection') {
        const result = await farmService.viewFarm(guildId, userId);
        return privateReply(interaction, [collectionText(result.state)]);
      }
      if (action === 'cook') {
        const result = await farmService.cook(guildId, userId, {
          recipe: interaction.options.getString('recipe', true), quantity: interaction.options.getInteger('quantity') ?? 1,
        });
        return sendKitchenPanel(interaction, result, [cookNotice(result)], animationFor('cook', result));
      }
      if (action === 'eat') {
        const result = await farmService.eat(guildId, userId, { recipe: interaction.options.getString('dish', true) });
        return sendKitchenPanel(interaction, result, [eatNotice(result)], animationFor('eat', result));
      }
      if (action === 'gift') {
        const receiver = interaction.options.getUser('user', true);
        if (receiver.bot) throw new FarmError('FARM_GIFT_BOT', '料理只能送給真人成員。');
        const result = await farmService.gift(guildId, userId, {
          receiverId: receiver.id, recipe: interaction.options.getString('dish', true),
          quantity: interaction.options.getInteger('quantity') ?? 1,
        });
        await interaction.reply({
          content: `🎁 ${interaction.user} 送給 ${receiver} ${result.quantity} 份${result.recipe.name}！`
            + `收到的料理可以用 /kitchen eat 或 /kitchen pantry 的卡片吃掉，得到農場加成（不能轉賣）。`,
          allowedMentions: { users: [receiver.id] },
        });
        return { ok: true, giftsLeft: result.giftsLeft };
      }
      if (action === 'sell') {
        const result = await farmService.sell(guildId, userId, {
          kind: 'dish', key: interaction.options.getString('dish'), quantity: interaction.options.getInteger('quantity'),
        });
        return sendKitchenPanel(interaction, result, [saleNotice(result)], animationFor('dish-sell', result));
      }
      return replyEphemeral(interaction, '找不到這個廚房子指令。');
    } catch (error) {
      return replyFarmError(interaction, error);
    }
  },
};
