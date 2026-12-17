// Lucide icons (https://lucide.dev, ISC) as DOM, built from the icon node data with
// createElementNS (never innerHTML). Every name agents and app configs may use is in
// ICON_NAMES (validated synchronously); the path data of the icons the page itself uses
// is here (SHELL, the entry), the others' in ./icons-catalogue.ts, a chunk loaded with
// the first one shown: icon() returns its <svg> at once (sized, empty) and fills it then.
// To use another icon: add it to ICON_NAMES and its data to SHELL when the page's own
// code shows it (tests/icons.test.ts checks), else to the catalogue.
import { loadOnce } from '../load-once.ts';
import * as Lucide from 'lucide';

export type IconNode = [tag: string, attrs: Record<string, string | number | undefined>][];

const NAMES = [
	'menu',
	'panel-left',
	'plus',
	'search',
	'send',
	'arrow-up',
	'square',
	'mic',
	'mic-off',
	'audio-waveform',
	'audio-lines',
	'paperclip',
	'image',
	'file',
	'file-text',
	'folder',
	'database',
	'camera',
	'x',
	'check',
	'chevron-down',
	'chevron-right',
	'chevron-up',
	'chevron-left',
	'arrow-down',
	'arrow-left',
	'copy',
	'download',
	'upload',
	'pencil',
	'trash',
	'terminal',
	'globe',
	'brain',
	'wrench',
	'shield',
	'lock',
	'lock-open',
	'monitor',
	'laptop',
	'settings',
	'sun',
	'moon',
	'sparkles',
	'gauge',
	'list-checks',
	'clock',
	'history',
	'refresh-cw',
	'loader-circle',
	'maximize',
	'minimize',
	'code',
	'external-link',
	'link',
	'share',
	'qr-code',
	'scan-line',
	'user',
	'bot',
	'log-in',
	'log-out',
	'wallet',
	'credit-card',
	'circle-alert',
	'circle-check',
	'info',
	'triangle-alert',
	'play',
	'pause',
	'volume-2',
	'volume-x',
	'ellipsis',
	'message-square',
	'message-square-plus',
	'star',
	'zap',
	'book-open',
	'languages',
	'house',
	'calendar',
	'mail',
	'phone',
	'map-pin',
	'bell',
	'bookmark',
	'heart',
	'thumbs-up',
	'thumbs-down',
	'eye',
	'eye-off',
	'funnel',
	'sliders-horizontal',
	'list',
	'list-todo',
	'layout-grid',
	'table',
	'chart-column',
	'chart-line',
	'chart-pie',
	'trending-up',
	'trending-down',
	'activity',
	'dollar-sign',
	'receipt',
	'shopping-cart',
	'package',
	'truck',
	'gift',
	'tag',
	'building',
	'briefcase',
	'graduation-cap',
	'award',
	'trophy',
	'target',
	'flag',
	'rocket',
	'lightbulb',
	'puzzle',
	'layers',
	'cloud',
	'server',
	'smartphone',
	'video',
	'palette',
	'calculator',
	'key',
	'shield-check',
	'users',
	'user-plus',
	'message-circle',
	'inbox',
	'archive',
	'save',
	'folder-open',
	'clipboard',
	'circle-question-mark',
	'circle-x',
	'circle-plus',
	'minus',
	'arrow-right',
	'arrow-up-right',
	'rotate-ccw',
	'timer',
	'badge-check',
	'git-branch',
	'bug',
	'percent',
	'share-2',
	'zoom-in',
	'ban',
	'coffee',
	'plane',
	'map',
	'compass',
] as const;

export type IconName = (typeof NAMES)[number];
export const ICON_NAMES = NAMES as unknown as IconName[];
const KNOWN = new Set<string>(NAMES);

const SHELL = {
	'panel-left': Lucide.PanelLeft,
	plus: Lucide.Plus,
	search: Lucide.Search,
	'arrow-up': Lucide.ArrowUp,
	square: Lucide.Square,
	mic: Lucide.Mic,
	'mic-off': Lucide.MicOff,
	'audio-waveform': Lucide.AudioWaveform,
	'audio-lines': Lucide.AudioLines,
	paperclip: Lucide.Paperclip,
	image: Lucide.Image,
	'file-text': Lucide.FileText,
	folder: Lucide.Folder,
	database: Lucide.Database,
	camera: Lucide.Camera,
	x: Lucide.X,
	check: Lucide.Check,
	'chevron-down': Lucide.ChevronDown,
	'chevron-right': Lucide.ChevronRight,
	'chevron-up': Lucide.ChevronUp,
	'chevron-left': Lucide.ChevronLeft,
	'arrow-down': Lucide.ArrowDown,
	copy: Lucide.Copy,
	download: Lucide.Download,
	upload: Lucide.Upload,
	pencil: Lucide.Pencil,
	trash: Lucide.Trash,
	terminal: Lucide.Terminal,
	globe: Lucide.Globe,
	brain: Lucide.Brain,
	wrench: Lucide.Wrench,
	shield: Lucide.Shield,
	lock: Lucide.Lock,
	'lock-open': Lucide.LockOpen,
	monitor: Lucide.Monitor,
	laptop: Lucide.Laptop,
	settings: Lucide.Settings,
	sparkles: Lucide.Sparkles,
	'list-checks': Lucide.ListChecks,
	clock: Lucide.Clock,
	history: Lucide.History,
	'refresh-cw': Lucide.RefreshCw,
	maximize: Lucide.Maximize,
	minimize: Lucide.Minimize,
	'external-link': Lucide.ExternalLink,
	'qr-code': Lucide.QrCode,
	'scan-line': Lucide.ScanLine,
	'log-in': Lucide.LogIn,
	'log-out': Lucide.LogOut,
	'credit-card': Lucide.CreditCard,
	'circle-alert': Lucide.CircleAlert,
	'circle-check': Lucide.CircleCheck,
	info: Lucide.Info,
	'triangle-alert': Lucide.TriangleAlert,
	play: Lucide.Play,
	pause: Lucide.Pause,
	'volume-2': Lucide.Volume2,
	phone: Lucide.Phone,
	'message-square': Lucide.MessageSquare,
	'message-square-plus': Lucide.MessageSquarePlus,
	zap: Lucide.Zap,
	house: Lucide.House,
	'sliders-horizontal': Lucide.SlidersHorizontal,
	'layout-grid': Lucide.LayoutGrid,
	package: Lucide.Package,
	server: Lucide.Server,
	'shield-check': Lucide.ShieldCheck,
	'folder-open': Lucide.FolderOpen,
	clipboard: Lucide.Clipboard,
	minus: Lucide.Minus,
	'arrow-right': Lucide.ArrowRight,
	'arrow-up-right': Lucide.ArrowUpRight,
	'rotate-ccw': Lucide.RotateCcw,
	ban: Lucide.Ban,
} satisfies Partial<Record<IconName, IconNode>>;

/** Icons whose data is in the entry. */
export type ShellIcon = keyof typeof SHELL;
export const SHELL_ICONS = Object.keys(SHELL) as ShellIcon[];

const loadCatalogue = loadOnce(async () => (await import('./icons-catalogue.ts')).CATALOGUE);

/** Loads the other icons' data (once; again after a failure). */
export async function loadIcons(): Promise<void> {
	await loadCatalogue();
}

const SVG = 'http://www.w3.org/2000/svg';

/** An icon in the current text colour. Decorative (`aria-hidden`) unless `label` is
 * given, which makes it an image with that accessible name. */
export function icon(name: IconName, options: { size?: number; label?: string } = {}): SVGSVGElement {
	if (!KNOWN.has(name)) throw new TypeError(`unknown icon "${name}"`);
	const size = String(options.size ?? 24);
	const svg = document.createElementNS(SVG, 'svg');
	const attrs: Record<string, string> = {
		width: size,
		height: size,
		viewBox: '0 0 24 24',
		fill: 'none',
		stroke: 'currentColor',
		'stroke-width': '2',
		'stroke-linecap': 'round',
		'stroke-linejoin': 'round',
		class: `g-icon g-icon-${name}`,
	};
	for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
	if (options.label) {
		svg.setAttribute('role', 'img');
		svg.setAttribute('aria-label', options.label);
	} else svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('focusable', 'false');
	const shell = name as ShellIcon;
	const extra = name as Exclude<IconName, ShellIcon>;
	const node = SHELL[shell] ?? loadCatalogue.now()?.[extra];
	if (node) draw(svg, node);
	else
		loadCatalogue().then(
			catalogue => draw(svg, catalogue[extra]),
			() => {}, // stays an empty square (decorative); the next icon asks again
		);
	return svg;
}

function draw(svg: SVGSVGElement, node: IconNode): void {
	for (const [tag, props] of node) {
		const child = document.createElementNS(SVG, tag);
		for (const [k, v] of Object.entries(props)) if (v !== undefined) child.setAttribute(k, String(v));
		svg.append(child);
	}
}
