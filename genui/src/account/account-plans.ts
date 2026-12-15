// The paywall: the product's plans (1 / 12 months), the rules, buying. A chunk of its own:
// shown by the account gate when the membership does not reach the app's level, and in the
// account menu's "Plans" (./account.ts decides when; this only draws and buys).
import { alertBox } from './account.ts';
import { gButton, h } from '../chat-ui/dom.ts';
import type { AccountConfig } from '../app/config.ts';
import { type Strings, t } from '../i18n/i18n.ts';
import type { Entitlement, Product, ProductItem, Sub3 } from '../../../clients/ts/sub3.ts';
import '../i18n/i18n-more.ts';

/** What the plans read from the account. */
export interface PlansContext {
	s: Strings;
	config: Pick<AccountConfig, 'sandbox'>;
	sub3: Pick<Sub3, 'product' | 'subscribe'>;
	/** The membership as shown (the last good answer while sub3 cannot be reached). */
	shown(): Entitlement | null;
	/** Paid, waiting for the chain. */
	pending(): boolean;
	planLine(): string;
	date(unix: number): string;
	buy(item: string, units?: number): Promise<void>;
}

/** Fills `root` (a .c-plans showing a busy line) with the plans; `again()` makes a fresh one (Retry). */
export function fillPlans(root: HTMLElement, o: PlansContext, again: () => HTMLElement): void {
	const { s, sub3, config } = o;
	const shown = () => o.shown();
	const pending = () => o.pending();
	let months = 1;
	let product: Product | null = null;
	const render = () => {
		if (!product) return;
		const e = shown();
		const membership = e?.tier && e.end ? e : null;
		const tiers = product.items.filter((i) => i.kind === 'tier' && i.active).sort((a, b) => a.level - b.level);
		const lifetimes = product.items.filter((i) => i.kind === 'lifetime' && i.active);
		const head = h('div', 'c-plans-head', h('h2', 'c-plans-title', membership || e?.lifetime.length ? s.yourPlan : s.choosePlan));
		if (config.sandbox) {
			const badge = h('span', 'g-badge', s.sandbox);
			badge.title = s.ruleSandbox;
			head.append(badge);
		}
		const parts: HTMLElement[] = [head];
		if (membership || e?.lifetime.length) parts.push(h('p', 'c-plans-lead', o.planLine()));
		if (pending()) parts.push(alertBox(s.pending, '', 'info'));
		if (tiers.length) {
			const seg = h('div', 'c-segmented');
			seg.setAttribute('role', 'group');
			for (const [n, label] of [
				[1, s.month1],
				[12, s.month12],
			] as const) {
				const b = h('button', 'c-seg', label);
				b.type = 'button';
				b.setAttribute('aria-pressed', String(n === months));
				b.addEventListener('click', () => ((months = n), render()));
				seg.append(b);
			}
			parts.push(seg);
		}
		const grid = h('div', 'c-plan-grid');
		for (const item of [...tiers, ...lifetimes]) grid.append(card(item, membership));
		parts.push(grid);
		const rules = h('ul', 'c-rules');
		for (const rule of [s.ruleEnd, s.ruleRenew, s.ruleUpgrade, s.ruleDowngrade, s.rulePay, ...(config.sandbox ? [s.ruleSandbox] : [])]) rules.append(h('li', '', rule));
		parts.push(rules);
		root.replaceChildren(...parts);
	};
	const card = (item: ProductItem, membership: Entitlement | null) => {
		const el = h('div', 'c-plan');
		const tier = item.kind === 'tier';
		const price = tier && months === 12 ? t(s.perYear, { price: (Number(item.price) * 10).toFixed(2) }) : t(tier ? s.perMonth : s.once, { price: item.price });
		el.append(h('h3', 'c-plan-name', item.name), h('p', 'c-price', price));
		let action: HTMLElement;
		const owned = !tier && shown()?.lifetime.includes(item.key);
		if (pending()) action = h('span', 'c-muted', s.pending);
		else if (owned) action = h('span', 'g-badge', s.owned);
		else if (tier && membership && item.key !== membership.tier && item.level <= (membership.level ?? 0)) action = h('span', 'c-muted', t(s.availableAfter, { date: o.date(membership.end!) }));
		else {
			const label = !tier || !membership ? s.buy : item.key === membership.tier ? s.renew : s.upgrade;
			action = gButton(label, membership && item.key !== membership.tier ? 'secondary' : 'primary', () => void o.buy(item.key, tier ? months : undefined));
		}
		el.append(action);
		return el;
	};
	sub3.product().then(
		(p) => ((product = p), render()),
		() => root.replaceChildren(alertBox(s.plansUnavailable, '', 'warning'), gButton(s.retry, 'secondary', () => root.replaceWith(again()))),
	);
	const stop = sub3.subscribe(() => (root.isConnected ? render() : stop()));
}

