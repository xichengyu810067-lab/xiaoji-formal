const { Events } = require('discord.js');
const { handleBlackjackButton } = require('../systems/casino/casinoService');
const { handlePollButton } = require('../systems/community/pollService');
const { CUSTOM_ID_PREFIX: CHAT_POLL_PREFIX, handleChatPollButton } = require('../systems/conversation/chatPoll');
const { CUSTOM_ID_PREFIX: CHAT_COMMAND_PREFIX, handleChatCommandButton } = require('../systems/conversation/chatCommands');
const { CUSTOM_ID_PREFIX: MEMORY_CONSENT_PREFIX, handleMemoryConsentButton } = require('../systems/conversation/memoryConsent');
const { CUSTOM_ID_PREFIX: SPARK_RELAY_PREFIX, handleSparkRelayInteraction } = require('../systems/community/sparkRelay/discord');
const { CUSTOM_ID_PREFIX: ANON_PANEL_PREFIX, handleAnonymousPanelInteraction } = require('../systems/community/anonymousPanel');
const { replyEphemeral } = require('../utils/moderation');
const { recordPublicInteraction } = require('../systems/status/publicStatusService');
const { recordCommandUsage } = require('../systems/community/featureStats');
const { interactionSubcommand, recordCommandOutcome } = require('../platform/commandHealth');
const logger = require('../utils/logger');
const { getClientExtensionHost } = require('../extensions/extensionHost');
const { getBoardRuntime } = require('../systems/games/board/core/boardRuntimeRegistry');
const { getSoloRuntime } = require('../systems/games/soloRuntimeRegistry');
const { handleFarmComponent } = require('../systems/farm/discord/farmDiscord');
const { CUSTOM_ID_PREFIX: FARM_PREFIX } = require('../systems/farm/discord/farmPresenter');
const { authorizeInteraction } = require('../platform/testControlIngress');

// An AutocompleteInteraction has no reply()/followUp(); the only valid answer is a suggestion list. The interaction
// may already be gone (Discord code 10062, "Unknown interaction") or answered. None of that may escape as an
// unhandled rejection, so a failed respond is swallowed and only its code is logged.
async function respondWithNoSuggestions(interaction, context) {
  try {
    await interaction.respond([]);
  } catch (error) {
    logger.warn(`${context}。code=${error?.code ?? error?.name ?? 'unknown'}`);
  }
}

// Runs a slash command that a chat with 小吉 prepared and its member confirmed (chatCommands.js): the same run, outcome
// records and failure notice as the command typed. Resolves to true when the command finished.
async function runConfirmedChatCommand(extensionHost, commandInteraction) {
  const { commandName } = commandInteraction;
  const command = commandInteraction.client.commands.get(commandName);
  if (!command) {
    await replyEphemeral(commandInteraction, '找不到這個指令，請重新部署 slash commands。');
    return false;
  }
  const subcommand = interactionSubcommand(commandInteraction);
  try {
    logger.info(`[COMMAND_REPLY] executing /${commandName} confirmed from chat`);
    await extensionHost.runCommand(command, 'execute', commandInteraction);
    recordCommandOutcome(commandName, subcommand, true);
    await recordCommandUsage(commandName, true);
    return true;
  } catch (error) {
    recordCommandOutcome(commandName, subcommand, false);
    await recordCommandUsage(commandName, false);
    logger.error(`/${commandName} from chat failed`, error);
    try {
      await replyEphemeral(commandInteraction, '指令執行失敗，請稍後再試。');
    } catch (replyError) {
      logger.warn(`/${commandName} 失敗通知無法送出。code=${replyError?.code ?? replyError?.name ?? 'unknown'}`);
    }
    return false;
  }
}

module.exports = {
  name: Events.InteractionCreate,

  async execute(interaction) {
    if (!authorizeInteraction(interaction)) return;
    const extensionHost = getClientExtensionHost(interaction.client);
    const extensionGuard = await extensionHost.guardInteraction({
      interaction,
      commandName: interaction.commandName || null,
    });
    if (extensionGuard.handled) return;

    const extensionResult = await extensionHost.runHook('interactionCreate', { interaction }, { stopOnHandled: true });
    if (extensionResult.some((item) => item.result?.handled)) return;

    if (interaction.isButton() && interaction.customId?.startsWith('coin-admin|1|add|')) {
      const command = interaction.client.commands.get('coin-admin');
      if (!command?.handleComponent) {
        await replyEphemeral(interaction, '加幣面板暫時無法使用，請重新執行 /coin-admin add。');
        return;
      }
      try {
        await command.handleComponent(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('/coin-admin component failed', error);
        await replyEphemeral(interaction, '加幣面板處理失敗，請稍後再試。');
      }
      return;
    }

    if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu?.()) &&
      interaction.customId?.startsWith('solo|1|')) {
      await getSoloRuntime().handleInteraction(interaction);
      await recordPublicInteraction();
      return;
    }

    if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu?.()) &&
      interaction.customId?.startsWith('board|')) {
      await getBoardRuntime().handleInteraction(interaction);
      await recordPublicInteraction();
      return;
    }

    if ((interaction.isButton() || interaction.isStringSelectMenu?.() || interaction.isUserSelectMenu?.())
      && interaction.customId?.startsWith(FARM_PREFIX)) {
      try {
        await handleFarmComponent(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('farm button handling failed', error);
        await replyEphemeral(interaction, '農場面板處理失敗，請用 /farm view 重新打開。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('casino:blackjack:')) {
      try {
        await handleBlackjackButton(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('blackjack button handling failed', error);
        await replyEphemeral(interaction, '21點處理失敗，請稍後再試。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(CHAT_POLL_PREFIX)) {
      try {
        await handleChatPollButton(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('chat poll button handling failed', error);
        await replyEphemeral(interaction, '投票處理失敗，請稍後再試。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(CHAT_COMMAND_PREFIX)) {
      try {
        await handleChatCommandButton(interaction, {
          runCommand: (commandInteraction) => runConfirmedChatCommand(extensionHost, commandInteraction),
        });
        await recordPublicInteraction();
      } catch (error) {
        logger.error('chat command button handling failed', error);
        await replyEphemeral(interaction, '指令處理失敗，請稍後再試。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('memdelete|1|')) {
      const command = interaction.client.commands.get('memory');
      try {
        if (!command?.handleComponent) throw new Error('memory command unavailable');
        await command.handleComponent(interaction);
      } catch (error) {
        logger.error('memory delete button handling failed', error);
        await replyEphemeral(interaction, '刪除失敗，請稍後再用 /memory delete 試一次。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith(MEMORY_CONSENT_PREFIX)) {
      try {
        await handleMemoryConsentButton(interaction);
      } catch (error) {
        logger.error('memory consent button handling failed', error);
        await replyEphemeral(interaction, '記憶設定失敗，請稍後用 /memory share 設定。');
      }
      return;
    }

    if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId?.startsWith(SPARK_RELAY_PREFIX)) {
      await handleSparkRelayInteraction(interaction);
      await recordPublicInteraction();
      return;
    }

    if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId?.startsWith(ANON_PANEL_PREFIX)) {
      try {
        await handleAnonymousPanelInteraction(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('anonymous panel handling failed', error);
        await replyEphemeral(interaction, '匿名投稿處理失敗，請稍後再試。');
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('poll:')) {
      try {
        await handlePollButton(interaction);
        await recordPublicInteraction();
      } catch (error) {
        logger.error('poll button handling failed', error);
        await replyEphemeral(interaction, '投票處理失敗，請稍後再試。');
      }
      return;
    }

    if (interaction.isAutocomplete?.()) {
      const command = interaction.client.commands.get(interaction.commandName);
      if (!command?.autocomplete) {
        await respondWithNoSuggestions(interaction, '沒有自動完成處理器時的空清單回應失敗');
        return;
      }
      try {
        await extensionHost.runCommand(command, 'autocomplete', interaction);
      } catch (error) {
        logger.error(`/${interaction.commandName} autocomplete failed`, error);
        if (!interaction.responded) await respondWithNoSuggestions(interaction, '自動完成失敗後的空清單回應失敗');
      }
      return;
    }

    if (!interaction.isChatInputCommand()) {
      return;
    }

    const command = interaction.client.commands.get(interaction.commandName);

    if (!command) {
      await replyEphemeral(interaction, '找不到這個指令，請重新部署 slash commands。');
      return;
    }

    // Whether the run finished or threw, per command and subcommand, for the public status page.
    const subcommand = interactionSubcommand(interaction);
    try {
      logger.info(`[COMMAND_REPLY] executing /${interaction.commandName}`);
      await extensionHost.runCommand(command, 'execute', interaction);
      recordCommandOutcome(interaction.commandName, subcommand, true);
      await recordPublicInteraction();
      await recordCommandUsage(interaction.commandName, true);
    } catch (error) {
      recordCommandOutcome(interaction.commandName, subcommand, false);
      await recordCommandUsage(interaction.commandName, false);
      logger.error(`/${interaction.commandName} failed`, error);
      // The interaction may already be gone (10062, "Unknown interaction") or answered; the failure
      // notice must not escape as an uncaught exception, so only its code is logged.
      try {
        await replyEphemeral(interaction, '指令執行失敗，請稍後再試。');
      } catch (replyError) {
        logger.warn(`/${interaction.commandName} 失敗通知無法送出。code=${replyError?.code ?? replyError?.name ?? 'unknown'}`);
      }
    }
  },
};
