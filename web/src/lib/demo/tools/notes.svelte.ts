// The demo page's own little app: notes, kept in this browser. The agent
// reaches it through the `notes_*` page tools: the way an app's own
// features become tools for the agent on the person's computer.

export type Note = { id: string; title: string; body: string; updated: number };

const KEY = 'webacp.notes';
const seed: Note[] = [
	{
		id: 'launch',
		title: 'Launch plan',
		body: 'Launch moved to March 3.\nOwner: Lin. Budget: 12k.\n\n- [ ] Press kit\n- [ ] Pricing page\n- [x] Beta invites',
		updated: Date.now()
	}
];

export class Notes {
	items = $state<Note[]>(load());
	selected = $state<string>('');

	get(id: string) {
		return this.items.find((n) => n.id === id);
	}

	save(input: { id?: string; title: string; body: string }): Note {
		const existing = input.id ? this.get(input.id) : undefined;
		if (existing) {
			existing.title = input.title;
			existing.body = input.body;
			existing.updated = Date.now();
			this.#persist();
			return existing;
		}
		const note: Note = { id: crypto.randomUUID().slice(0, 8), title: input.title, body: input.body, updated: Date.now() };
		this.items.unshift(note);
		this.selected = note.id;
		this.#persist();
		return note;
	}

	remove(id: string) {
		const before = this.items.length;
		this.items = this.items.filter((n) => n.id !== id);
		if (this.selected === id) this.selected = '';
		this.#persist();
		return this.items.length < before;
	}

	touch() {
		this.#persist();
	}

	#persist() {
		localStorage.setItem(KEY, JSON.stringify($state.snapshot(this.items)));
	}
}

function load(): Note[] {
	try {
		const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null');
		return Array.isArray(stored) ? stored : seed;
	} catch {
		return seed;
	}
}
