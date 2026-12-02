import type {
  ChatInputCommandInteraction,
  Client,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { Logger } from '../logger.js';
import type { TeleHookClient } from '../services/telehook.js';
import type { StateStore } from '../state/store.js';
import type { VoiceManager } from '../voice/manager.js';

export interface CommandContext {
  client: Client<true>;
  store: StateStore;
  voice: VoiceManager;
  telehook: TeleHookClient;
  log: Logger;
}

export interface Command {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  execute(interaction: ChatInputCommandInteraction<'cached'>, ctx: CommandContext): Promise<void>;
}
