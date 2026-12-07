<script lang="ts">
	// A small set of stroke icons (24×24 grid), drawn here so the demo has
	// no icon dependency.
	type Name =
		| 'arrow-up' | 'stop' | 'plus' | 'chevron-down' | 'chevron-right' | 'check' | 'x' | 'lock' | 'unlock'
		| 'folder' | 'terminal' | 'file' | 'pencil' | 'search' | 'globe' | 'brain' | 'trash' | 'move' | 'tool'
		| 'panel' | 'copy' | 'computer' | 'arrow-down' | 'shield' | 'list' | 'menu';
	let { name, size = 16 }: { name: Name; size?: number } = $props();

	const paths: Record<Name, string> = {
		'arrow-up': 'M12 19V5M5 12l7-7 7 7',
		stop: 'M7 7h10v10H7z',
		plus: 'M12 5v14M5 12h14',
		'chevron-down': 'M6 9l6 6 6-6',
		'chevron-right': 'M9 6l6 6-6 6',
		check: 'M5 12.5l4.5 4.5L19 7.5',
		x: 'M6 6l12 12M18 6L6 18',
		lock: 'M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z',
		unlock: 'M7 11V8a5 5 0 0 1 9.6-2M5 11h14v10H5z',
		folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
		terminal: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3',
		file: 'M7 3h7l5 5v13H7zM14 3v5h5',
		pencil: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
		search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
		globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z',
		brain: 'M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a3 3 0 0 0-3-1zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1',
		trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
		move: 'M5 12h14M15 8l4 4-4 4',
		tool: 'M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z',
		panel: 'M4 5h16v14H4zM15 5v14',
		copy: 'M9 9h11v11H9zM5 15V4h11',
		computer: 'M4 5h16v11H4zM9 20h6M12 16v4',
		'arrow-down': 'M12 5v14M5 12l7 7 7-7',
		shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
		list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
		menu: 'M4 7h16M4 12h16M4 17h16'
	};
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
	<path d={paths[name]} />
</svg>
