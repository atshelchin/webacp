<script lang="ts" module>
	// The demo's icons, all from Lucide (https://lucide.dev), by the names the
	// components use.
	import {
		ArrowDown,
		ArrowUp,
		AudioLines,
		Clock,
		Brain,
		Check,
		ChevronDown,
		ChevronRight,
		ClipboardPaste,
		Code,
		Copy,
		File,
		FileText,
		Folder,
		Gauge,
		Globe,
		ListChecks,
		Lock,
		LockOpen,
		Maximize2,
		Menu,
		Mic,
		MicOff,
		Pause,
		Play,
		Monitor,
		MoveRight,
		PanelRight,
		Paperclip,
		Pencil,
		Plus,
		QrCode,
		RotateCw,
		ScanLine,
		Search,
		ShieldCheck,
		Sparkles,
		Square,
		SquareTerminal,
		Trash,
		Volume2,
		Wrench,
		X
	} from '@lucide/svelte';

	const icons = {
		'arrow-up': ArrowUp,
		'arrow-down': ArrowDown,
		stop: Square,
		plus: Plus,
		'chevron-down': ChevronDown,
		'chevron-right': ChevronRight,
		check: Check,
		x: X,
		lock: Lock,
		unlock: LockOpen,
		folder: Folder,
		terminal: SquareTerminal,
		file: File,
		text: FileText,
		pasted: ClipboardPaste,
		pencil: Pencil,
		search: Search,
		globe: Globe,
		brain: Brain,
		trash: Trash,
		move: MoveRight,
		tool: Wrench,
		panel: PanelRight,
		copy: Copy,
		computer: Monitor,
		shield: ShieldCheck,
		list: ListChecks,
		menu: Menu,
		paperclip: Paperclip,
		qr: QrCode,
		model: Sparkles,
		effort: Gauge,
		mic: Mic,
		'mic-off': MicOff,
		voice: AudioLines,
		speaker: Volume2,
		play: Play,
		pause: Pause,
		clock: Clock,
		code: Code,
		reload: RotateCw,
		expand: Maximize2,
		scan: ScanLine
	} as const;

	export type IconName = keyof typeof icons;
</script>

<script lang="ts">
	let { name, size = 16 }: { name: IconName; size?: number } = $props();
	const Glyph = $derived(icons[name]);
</script>

<Glyph {size} strokeWidth={1.8} aria-hidden="true" />
