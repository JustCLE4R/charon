import { ActivityType, type ActivitiesOptions, type PresenceData } from 'discord.js';
import type { ActivityKind, SavedPresence } from './state/store.js';

const ACTIVITY_TYPE_MAP: Record<ActivityKind, ActivityType> = {
  Playing: ActivityType.Playing,
  Listening: ActivityType.Listening,
  Watching: ActivityType.Watching,
  Competing: ActivityType.Competing,
  Custom: ActivityType.Custom,
};

export function buildPresence(saved: SavedPresence | null): PresenceData {
  if (!saved) return { status: 'online', activities: [] };
  const activity: ActivitiesOptions =
    saved.type === 'Custom'
      ? // Custom statuses display `state`; `name` is required by the API but not shown.
        { type: ActivityType.Custom, name: 'Custom Status', state: saved.text }
      : { type: ACTIVITY_TYPE_MAP[saved.type], name: saved.text };
  return { status: saved.status, activities: [activity] };
}
