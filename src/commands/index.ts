import { activity } from './activity.js';
import { join } from './join.js';
import { leave } from './leave.js';
import { mode } from './mode.js';
import { status } from './status.js';
import type { Command } from './types.js';

export const commands: readonly Command[] = [join, leave, mode, activity, status];

export const commandMap: ReadonlyMap<string, Command> = new Map(commands.map((c) => [c.data.name, c]));
