// Where to get each built-in agent, shown when the person picks one this
// computer does not have. Display copy only: `available` stays the device's
// truth. Keyed by id; an unknown or custom agent falls back to its command.

import { installGuide as sharedGuide, type InstallGuide } from '../../../../../clients/ts/agents.ts';
export type { InstallGuide };

const cursor = { site: 'https://cursor.com/cli', note: 'Install the Cursor CLI, then run `cursor-agent login`.' };

/** How to install `id` on this computer, or a plain note for unknown agents. */
export function installGuide(id: string, command?: string): InstallGuide {
	return id === 'cursor' ? cursor : sharedGuide(id, command);
}
