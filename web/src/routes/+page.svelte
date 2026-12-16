<script lang="ts">
	import { onMount } from 'svelte';
	import LogoMark from '#lib/LogoMark.svelte';

	type Lang = 'en' | 'zh';
	type Stage = 'pair' | 'prompt' | 'approve';
	type Os = 'unix' | 'windows';
	type DemoState = 'waiting' | 'running' | 'approved' | 'rejected';

	const GITHUB = 'https://github.com/atshelchin/webacp';
	const LINKS = {
		en: {
			protocol: `${GITHUB}/blob/main/docs/PROTOCOL.en.md`,
			security: `${GITHUB}/blob/main/SECURITY.md`,
			selfHost: `${GITHUB}/blob/main/docs/SELF-HOSTING.md`,
			usage: `${GITHUB}/blob/main/docs/USAGE.md`,
			minimal: `${GITHUB}/blob/main/examples/minimal/index.html`,
			clients: `${GITHUB}/tree/main/clients/ts`,
			genui: `${GITHUB}/tree/main/genui`
		},
		zh: {
			protocol: `${GITHUB}/blob/main/docs/PROTOCOL.md`,
			security: `${GITHUB}/blob/main/SECURITY.md`,
			selfHost: `${GITHUB}/blob/main/docs/SELF-HOSTING.md`,
			usage: `${GITHUB}/blob/main/docs/USAGE.md`,
			minimal: `${GITHUB}/blob/main/examples/minimal/index.html`,
			clients: `${GITHUB}/tree/main/clients/ts`,
			genui: `${GITHUB}/tree/main/genui`
		}
	};

	const INSTALL: Record<Os, string> = {
		unix: 'curl -fsSL https://webacp.dev/install.sh | sh',
		windows: 'irm https://webacp.dev/install.ps1 | iex'
	};

	const AGENTS = [
		'Claude Code',
		'Codex',
		'goose',
		'OpenCode',
		'Grok Build',
		'Antigravity',
		'CodeBuddy Code',
		'DeepSeek Harness'
	];

	const WAVE_BARS = [24, 46, 72, 38, 86, 62, 94, 54, 78, 42, 66, 34, 52, 22];

	const COPY = {
		en: {
			title: 'webacp — Your coding agent, on any web page',
			description:
				'Use the coding agents on your computer from any browser or phone. End-to-end encrypted, zero open ports, no VPN, no cloud VM.',
			nav: { demo: 'App', console: 'Console', protocol: 'Protocol', github: 'GitHub' },
			hero: {
				eyebrow: 'End-to-End Encrypted · Zero Open Ports',
				h1Line1: 'Your coding agent,',
				h1Line2: 'on any web page',
				lead: 'Your machine. Your files. Any browser or phone.',
				ctaPrimary: 'Open App',
				ctaSecondary: 'Install CLI',
				agentsLabel: 'Works with',
				scene: {
					interactiveHint: 'Interactive preview — click Allow once',
					termTitle: 'macbook-pro · ~/code/webacp',
					termFound: 'Edit src/auth.rs (+12 -4)',
					termWaiting: 'Waiting for approval from iPhone…',
					termApproved: 'Approved by iPhone via E2E channel',
					termRunning: '$ cargo test auth_retry',
					termPassed: 'test result: ok. 4 passed (0.42s)',
					termRejected: 'Cancelled by iPhone — command not run',
					phoneDevice: 'iPhone · webacp.dev',
					phoneEncrypted: 'E2E',
					phonePrompt: 'Fix the flaky retry test in auth.rs',
					permTitle: 'Run shell command',
					permCmd: 'cargo test auth_retry',
					allowBtn: 'Allow once',
					rejectBtn: 'Reject',
					allowedBadge: 'Allowed once',
					rejectedBadge: 'Rejected',
					replyOk: 'Fixed — 4/4 auth tests passing locally.',
					replyNo: 'Stopped. Nothing was executed.',
					replayBtn: 'Replay'
				}
			},
			relay: {
				heading: 'Zero open ports. Blind relay.',
				lead: 'Your computer connects out. The relay forwards ciphertext it can never read.',
				tabs: [
					{ id: 'pair' as Stage, label: 'Pair' },
					{ id: 'prompt' as Stage, label: 'Prompt' },
					{ id: 'approve' as Stage, label: 'Approve' }
				],
				nodes: {
					browser: 'Browser / Phone',
					relay: 'Blind Relay',
					relayTag: 'Ciphertext only',
					computer: 'Your Computer'
				},
				stages: {
					pair: {
						browserMeta: 'webacp.dev',
						browserBody: 'Check code 482 917 · Non-extractable key',
						relayBody: 'commit: 8f3a9c41…',
						computerMeta: 'webacp pair',
						computerBody: 'Approve webacp.dev? [482 917] → y'
					},
					prompt: {
						browserMeta: 'session/prompt',
						browserBody: '"Fix flaky retry test in auth.rs"',
						relayBody: '{ n: 4, c: "a9F2kL8xQ0mV9…==" }',
						computerMeta: 'Claude Code',
						computerBody: 'Reads ~/code/webacp with your login'
					},
					approve: {
						browserMeta: 'Permission card',
						browserBody: 'cargo test auth_retry → Allow once',
						relayBody: '{ n: 9, c: "x4Q8mP3rT7nB1…==" }',
						computerMeta: 'Local shell',
						computerBody: 'exit 0 in 0.42s · streamed encrypted'
					}
				},
				steps: [
					{ n: '1', title: 'Paste one line', desc: 'Install and pair from a single command in App.' },
					{ n: '2', title: 'Match six digits', desc: 'Confirm the site and check code in your terminal.' },
					{ n: '3', title: 'Use anywhere', desc: 'Open in any browser, or scan webacp link on mobile.' }
				]
			},
			features: {
				heading: 'Built for real work.',
				voice: {
					chip: 'CPU · ONNX · 10 LANGS',
					title: 'Offline local voice',
					desc: 'Speech recognition and streaming replies run on your CPU. Zero cloud bill.'
				},
				preview: {
					leftLabel: 'webacp.dev',
					leftNote: 'Paired origin',
					rightLabel: 'preview.webacp.dev',
					rightNote: 'HTML · Widget · 3D',
					title: 'Sandboxed previews',
					desc: 'Active output runs off-origin in a sandbox. Secret files stay blocked.'
				},
				sessions: {
					rows: [
						{ name: 'auth-retry', state: 'live', detail: 'Claude Code · MacBook' },
						{ name: 'design-audit', state: 'parked', detail: 'Codex · parked 2h' },
						{ name: 'api-bench', state: 'synced', detail: 'OpenCode · Mac mini' }
					],
					title: 'Parallel warm sessions',
					desc: 'Reload or switch networks freely. Portable folders keep history and memory.'
				},
				securityNote: 'Mandatory E2E encryption · Secret files filtered · Management origin gated',
				securityLink: 'Security model',
				selfHostLink: 'Self-host relay'
			},
			closing: {
				installTitle: 'Start in 30 seconds.',
				unix: 'macOS / Linux',
				windows: 'Windows',
				copy: 'Copy',
				copied: 'Copied',
				copyFail: 'Copy manually',
				installNote: 'No admin rights · macOS, Linux & Windows.',
				allCli: 'All commands',
				quickCmds: [
					['webacp link', 'Phone QR'],
					['webacp service install', 'Auto-start']
				],
				devTitle: 'No SDK on purpose.',
				devLead: 'Speak plain ACP JSON-RPC. Users bring their own agents — zero token cost for you.',
				resources: [
					{ name: 'webacp.dev/llms.txt', desc: 'AI-agent integration guide & full blueprint (/llms-full.txt)' },
					{ name: 'examples/minimal/index.html', desc: 'Single-file zero-dependency demo' },
					{ name: 'docs/PROTOCOL.en.md', desc: 'Wire spec & test vectors' },
					{ name: 'clients/ts/', desc: 'Shared browser source' },
					{ name: 'genui/', desc: 'Static sites on visitors’ agents' }
				]
			},
			footer: {
				license: 'MIT',
				demo: 'App',
				console: 'Console',
				usage: 'Usage',
				protocol: 'Protocol',
				security: 'Security',
				selfHost: 'Self-host',
				github: 'GitHub'
			}
		},
		zh: {
			title: 'webacp — 在任何网页里使用你电脑上的编程 Agent',
			description: '在任何浏览器或手机里使用你电脑上的编程 Agent。端到端加密、不开端口、不用 VPN、不租云主机。',
			nav: { demo: '工作台', console: '控制台', protocol: '协议', github: 'GitHub' },
			hero: {
				eyebrow: '端到端加密 · 零开放端口',
				h1Line1: '你电脑上的 Agent，',
				h1Line2: '任意网页随时可用',
				lead: '跑在你的电脑，用你的文件，打开浏览器就能用。',
				ctaPrimary: '进入工作台',
				ctaSecondary: '安装命令行',
				agentsLabel: '自动发现',
				scene: {
					interactiveHint: '可交互演示 — 点击「允许」试试看',
					termTitle: 'macbook-pro · ~/code/webacp',
					termFound: '已修改 src/auth.rs (+12 -4)',
					termWaiting: '等待 iPhone 端批准执行…',
					termApproved: '已收到 iPhone 端到端加密批准',
					termRunning: '$ cargo test auth_retry',
					termPassed: 'test result: ok. 4 passed (0.42s)',
					termRejected: '已在 iPhone 取消 — 未执行命令',
					phoneDevice: 'iPhone · webacp.dev',
					phoneEncrypted: '端到端加密',
					phonePrompt: '修复 auth.rs 里偶发失败的重试测试',
					permTitle: '请求执行终端命令',
					permCmd: 'cargo test auth_retry',
					allowBtn: '仅此次允许',
					rejectBtn: '拒绝',
					allowedBadge: '已允许',
					rejectedBadge: '已拒绝',
					replyOk: '已修复——本地 4/4 测试全部通过。',
					replyNo: '已中止，未执行任何命令。',
					replayBtn: '重播'
				}
			},
			relay: {
				heading: '零开放端口，盲中继转发。',
				lead: '你的电脑主动外连，中继只转发密文，看不到任何内容。',
				tabs: [
					{ id: 'pair' as Stage, label: '配对' },
					{ id: 'prompt' as Stage, label: '对话' },
					{ id: 'approve' as Stage, label: '授权' }
				],
				nodes: {
					browser: '浏览器 / 手机',
					relay: '盲中继 Relay',
					relayTag: '仅转发密文',
					computer: '你的电脑'
				},
				stages: {
					pair: {
						browserMeta: 'webacp.dev',
						browserBody: '校验码 482 917 · 不可导出密钥',
						relayBody: 'commit: 8f3a9c41…',
						computerMeta: 'webacp pair',
						computerBody: '批准 webacp.dev？[482 917] → y'
					},
					prompt: {
						browserMeta: 'session/prompt',
						browserBody: '「修复 auth.rs 重试测试」',
						relayBody: '{ n: 4, c: "a9F2kL8xQ0mV9…==" }',
						computerMeta: 'Claude Code',
						computerBody: '直读本地项目，用你原有订阅'
					},
					approve: {
						browserMeta: '授权卡片',
						browserBody: 'cargo test auth_retry → 允许',
						relayBody: '{ n: 9, c: "x4Q8mP3rT7nB1…==" }',
						computerMeta: '本地终端',
						computerBody: 'exit 0 (0.42s) · 加密回传'
					}
				},
				steps: [
					{ n: '1', title: '粘贴一行命令', desc: '在工作台复制带配对码的安装命令。' },
					{ n: '2', title: '核对六位校验码', desc: '在终端确认页面来源与校验码一致。' },
					{ n: '3', title: '随时随地使用', desc: '桌面直连，手机扫 webacp link 二维码。' }
				]
			},
			features: {
				heading: '为真实日常开发而生。',
				voice: {
					chip: 'CPU · ONNX · 10 语种',
					title: '十语种离线语音',
					desc: '语音识别与流式朗读全在本机 CPU 运行，零云端账单。'
				},
				preview: {
					leftLabel: 'webacp.dev',
					leftNote: '已配对主源',
					rightLabel: 'preview.webacp.dev',
					rightNote: '网页 · 组件 · 3D',
					title: '文件与 3D 隔离预览',
					desc: '活跃预览隔离在独立源运行，自动屏蔽密钥。'
				},
				sessions: {
					rows: [
						{ name: 'auth-retry', state: 'live', detail: 'Claude Code · MacBook' },
						{ name: 'design-audit', state: 'parked', detail: 'Codex · 后台保活 2h' },
						{ name: 'api-bench', state: 'synced', detail: 'OpenCode · Mac mini' }
					],
					title: '多机并发，断线不丢',
					desc: '刷新断网自动保持两小时，数据可整包迁移。'
				},
				securityNote: '默认强制端到端加密 · 自动过滤敏感密钥 · 管理权限隔离',
				securityLink: '安全模型',
				selfHostLink: '自建中继'
			},
			closing: {
				installTitle: '30 秒连上你的电脑。',
				unix: 'macOS / Linux',
				windows: 'Windows',
				copy: '复制',
				copied: '已复制',
				copyFail: '请手动复制',
				installNote: '无需管理员权限 · 支持 macOS / Linux / Windows。',
				allCli: '全部命令',
				quickCmds: [
					['webacp link', '手机扫码'],
					['webacp service install', '后台自启']
				],
				devTitle: '故意不提供 SDK。',
				devLead: '直接讲标准 ACP JSON-RPC。用户自带订阅，你零 Token 成本。',
				resources: [
					{ name: 'webacp.dev/llms.txt', desc: '供 AI 编程 Agent 读取的接入指南（含 /llms-full.txt）' },
					{ name: 'examples/minimal/index.html', desc: '单文件零依赖示例' },
					{ name: 'docs/PROTOCOL.md', desc: '协议规范与测试向量' },
					{ name: 'clients/ts/', desc: '共用浏览器源码' },
					{ name: 'genui/', desc: '访客自有 Agent 驱动静态站' }
				]
			},
			footer: {
				license: 'MIT',
				demo: '工作台',
				console: '控制台',
				usage: '使用文档',
				protocol: '协议',
				security: '安全',
				selfHost: '自建中继',
				github: 'GitHub'
			}
		}
	} as const;

	let lang = $state<Lang>('en');
	let stage = $state<Stage>('pair');
	let os = $state<Os>('unix');
	let demoState = $state<DemoState>('waiting');
	let linkFlash = $state(false);
	let copyState = $state<'idle' | 'copied' | 'failed'>('idle');

	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	let demoTimer: ReturnType<typeof setTimeout> | undefined;
	let flashTimer: ReturnType<typeof setTimeout> | undefined;

	const t = $derived(COPY[lang]);
	const links = $derived(LINKS[lang]);
	const currentWire = $derived(t.relay.stages[stage]);

	onMount(() => {
		try {
			const saved = localStorage.getItem('webacp.lang');
			if (saved === 'en' || saved === 'zh') lang = saved;
		} catch {}
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
			if (demoTimer) clearTimeout(demoTimer);
			if (flashTimer) clearTimeout(flashTimer);
		};
	});

	function setLang(next: Lang) {
		lang = next;
		try {
			localStorage.setItem('webacp.lang', next);
		} catch {}
	}

	function triggerFlash() {
		if (flashTimer) clearTimeout(flashTimer);
		linkFlash = true;
		flashTimer = setTimeout(() => {
			linkFlash = false;
		}, 900);
	}

	function allowDemo() {
		if (demoTimer) clearTimeout(demoTimer);
		triggerFlash();
		demoState = 'running';
		demoTimer = setTimeout(() => {
			demoState = 'approved';
		}, 520);
	}

	function rejectDemo() {
		if (demoTimer) clearTimeout(demoTimer);
		triggerFlash();
		demoState = 'rejected';
	}

	function replayDemo() {
		if (demoTimer) clearTimeout(demoTimer);
		demoState = 'waiting';
	}

	async function copyInstall() {
		if (copyTimer) clearTimeout(copyTimer);
		try {
			await navigator.clipboard.writeText(INSTALL[os]);
			copyState = 'copied';
		} catch {
			copyState = 'failed';
		}
		copyTimer = setTimeout(() => {
			copyState = 'idle';
		}, 1800);
	}
</script>

<svelte:head>
	<title>{t.title}</title>
	<meta name="description" content={t.description} />
	<link rel="alternate" type="text/plain" href="/llms.txt" title="webacp LLM documentation" />
</svelte:head>

<div class="landing" lang={lang}>
	<!-- Sticky Architectural Topbar -->
	<nav class="topbar" aria-label="Primary">
		<div class="shell topbar-inner">
			<a class="brand" href="/">
				<LogoMark size={20} />
				<span>webacp</span>
			</a>

			<div class="nav-right">
				<div class="nav-links">
					<a href="/app">{t.nav.demo}</a>
					<a href={links.protocol}>{t.nav.protocol}</a>
					<a href={GITHUB}>{t.nav.github}</a>
				</div>
				<div class="lang-switch" role="group" aria-label="Language">
					<button
						type="button"
						class="lang-btn"
						aria-pressed={lang === 'en'}
						onclick={() => setLang('en')}
					>EN</button>
					<span class="lang-sep" aria-hidden="true">/</span>
					<button
						type="button"
						class="lang-btn"
						aria-pressed={lang === 'zh'}
						onclick={() => setLang('zh')}
					>中文</button>
				</div>
			</div>
		</div>
	</nav>

	<!-- Band 1: Hero + Live Dual-Device Interactive Scene -->
	<header class="hero-band">
		<div class="shell hero-shell">
			<div class="hero-grid">
				<div class="hero-copy">
					<p class="eyebrow">{t.hero.eyebrow}</p>
					<h1>
						<span>{t.hero.h1Line1}</span>
						<span>{t.hero.h1Line2}<span class="period" aria-hidden="true">{lang === 'zh' ? '。' : '.'}</span></span>
					</h1>
					<p class="hero-lead">{t.hero.lead}</p>
					<div class="cta-row">
						<a class="btn-primary" href="/app">{t.hero.ctaPrimary}</a>
						<a class="btn-secondary" href="#start">{t.hero.ctaSecondary}</a>
					</div>
				</div>

				<!-- Interactive Show-Don't-Tell Product Diorama -->
				<div class="scene" aria-label={t.hero.scene.interactiveHint}>
					<div class="scene-caption">
						<span class="live-dot" aria-hidden="true"></span>
						<span>{t.hero.scene.interactiveHint}</span>
					</div>

					<div class="scene-stage">
						<!-- Local Machine Terminal -->
						<div class="term-win">
							<div class="term-bar">
								<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
								<span class="term-title">{t.hero.scene.termTitle}</span>
							</div>
							<div class="term-body">
								<div class="t-line t-dim">claude-code · ACP session #4</div>
								<div class="t-line"><span class="t-ok">●</span> {t.hero.scene.termFound}</div>
								{#if demoState === 'waiting'}
									<div class="t-line t-wait">
										<span class="t-pulse" aria-hidden="true"></span>
										{t.hero.scene.termWaiting}
									</div>
								{:else if demoState === 'running'}
									<div class="t-line t-blue">✓ {t.hero.scene.termApproved}</div>
									<div class="t-line t-cmd">{t.hero.scene.termRunning}</div>
									<div class="t-line t-dim">running 4 tests…</div>
								{:else if demoState === 'approved'}
									<div class="t-line t-blue">✓ {t.hero.scene.termApproved}</div>
									<div class="t-line t-cmd">{t.hero.scene.termRunning}</div>
									<div class="t-line t-ok">{t.hero.scene.termPassed}</div>
								{:else}
									<div class="t-line t-warn">× {t.hero.scene.termRejected}</div>
								{/if}
							</div>
						</div>

						<!-- Encrypted Link Bridge -->
						<div class="scene-bridge" class:flashing={linkFlash} aria-hidden="true">
							<span>E2E ⇄</span>
						</div>

						<!-- Phone Browser Permission Card -->
						<div class="phone-card">
							<div class="phone-bar">
								<span class="phone-dev">{t.hero.scene.phoneDevice}</span>
								<span class="phone-e2e">{t.hero.scene.phoneEncrypted}</span>
							</div>
							<div class="phone-body">
								<div class="p-user">{t.hero.scene.phonePrompt}</div>

								<div class="perm-box">
									<div class="perm-head">
										<span class="perm-title">{t.hero.scene.permTitle}</span>
										{#if demoState === 'approved' || demoState === 'running'}
											<span class="perm-tag ok">{t.hero.scene.allowedBadge}</span>
										{:else if demoState === 'rejected'}
											<span class="perm-tag no">{t.hero.scene.rejectedBadge}</span>
										{/if}
									</div>
									<code class="perm-cmd">{t.hero.scene.permCmd}</code>

									{#if demoState === 'waiting'}
										<div class="perm-actions">
											<button type="button" class="perm-allow" onclick={allowDemo}>{t.hero.scene.allowBtn}</button>
											<button type="button" class="perm-reject" onclick={rejectDemo}>{t.hero.scene.rejectBtn}</button>
										</div>
									{/if}
								</div>

								{#if demoState === 'approved'}
									<div class="p-reply">
										<span>{t.hero.scene.replyOk}</span>
										<button type="button" class="replay-btn" onclick={replayDemo}>{t.hero.scene.replayBtn}</button>
									</div>
								{:else if demoState === 'rejected'}
									<div class="p-reply">
										<span>{t.hero.scene.replyNo}</span>
										<button type="button" class="replay-btn" onclick={replayDemo}>{t.hero.scene.replayBtn}</button>
									</div>
								{/if}
							</div>
						</div>
					</div>
				</div>
			</div>

			<!-- Quiet Single-Row Agents Roster -->
			<div class="agents-bar">
				<span class="agents-label">{t.hero.agentsLabel}</span>
				<ul class="agents-list">
					{#each AGENTS as agent (agent)}
						<li>{agent}</li>
					{/each}
				</ul>
			</div>
		</div>
	</header>

	<main>
		<!-- Band 2: Horizontal Blind-Relay Pipeline + 3-Step Strip -->
		<section class="band band-surface" id="architecture">
			<div class="shell">
				<div class="band-head">
					<div>
						<h2>{t.relay.heading}</h2>
						<p class="band-lead">{t.relay.lead}</p>
					</div>
					<div class="wire-tabs" role="tablist" aria-label={t.relay.heading}>
						{#each t.relay.tabs as tab (tab.id)}
							<button
								type="button"
								role="tab"
								class="wire-tab"
								aria-selected={stage === tab.id}
								onclick={() => (stage = tab.id)}
							>{tab.label}</button>
						{/each}
					</div>
				</div>

				<div class="pipeline" role="tabpanel">
					<div class="pipe-node">
						<div class="pipe-top">
							<span class="pipe-name">{t.relay.nodes.browser}</span>
							<span class="pipe-meta">{currentWire.browserMeta}</span>
						</div>
						<div class="pipe-body">{currentWire.browserBody}</div>
					</div>

					<div class="pipe-link" aria-hidden="true"><span>⇄</span></div>

					<div class="pipe-node pipe-relay">
						<div class="pipe-top">
							<span class="pipe-name">
								<span class="live-dot" aria-hidden="true"></span>
								{t.relay.nodes.relay}
							</span>
							<span class="pipe-badge">{t.relay.nodes.relayTag}</span>
						</div>
						<div class="pipe-body mono">{currentWire.relayBody}</div>
					</div>

					<div class="pipe-link" aria-hidden="true"><span>⇄</span></div>

					<div class="pipe-node pipe-local">
						<div class="pipe-top">
							<span class="pipe-name">{t.relay.nodes.computer}</span>
							<span class="pipe-meta">{currentWire.computerMeta}</span>
						</div>
						<div class="pipe-body">{currentWire.computerBody}</div>
					</div>
				</div>

				<ol class="steps-strip">
					{#each t.relay.steps as step (step.n)}
						<li>
							<span class="step-n">{step.n}</span>
							<div>
								<strong>{step.title}</strong>
								<span>{step.desc}</span>
							</div>
						</li>
					{/each}
				</ol>
			</div>
		</section>

		<!-- Band 3: Three Visual Capability Cards (Graphic Swiss Bento) -->
		<section class="band" id="features">
			<div class="shell">
				<h2 class="section-h2">{t.features.heading}</h2>

				<div class="bento">
					<!-- Card 1: Offline Voice Waveform -->
					<article class="bento-card">
						<div class="bento-art art-voice" aria-hidden="true">
							<div class="wave">
								{#each WAVE_BARS as h, idx (idx)}
									<span class="wave-bar" class:accent={idx >= 4 && idx <= 8} style:height={`${h}%`}></span>
								{/each}
							</div>
							<span class="art-chip">{t.features.voice.chip}</span>
						</div>
						<div class="bento-copy">
							<h3>{t.features.voice.title}</h3>
							<p>{t.features.voice.desc}</p>
						</div>
					</article>

					<!-- Card 2: Origin Isolation Schematic -->
					<article class="bento-card">
						<div class="bento-art art-iso" aria-hidden="true">
							<div class="iso-box iso-main">
								<span class="iso-host">{t.features.preview.leftLabel}</span>
								<span class="iso-sub">{t.features.preview.leftNote}</span>
							</div>
							<div class="iso-wall"></div>
							<div class="iso-box iso-sandbox">
								<span class="iso-host">{t.features.preview.rightLabel}</span>
								<span class="iso-sub">{t.features.preview.rightNote}</span>
							</div>
						</div>
						<div class="bento-copy">
							<h3>{t.features.preview.title}</h3>
							<p>{t.features.preview.desc}</p>
						</div>
					</article>

					<!-- Card 3: Parallel Warm Sessions -->
					<article class="bento-card">
						<div class="bento-art art-sessions" aria-hidden="true">
							{#each t.features.sessions.rows as row (row.name)}
								<div class="sess-row">
									<span class="sess-dot" class:live={row.state === 'live'} class:parked={row.state === 'parked'}></span>
									<span class="sess-name">{row.name}</span>
									<span class="sess-detail">{row.detail}</span>
								</div>
							{/each}
						</div>
						<div class="bento-copy">
							<h3>{t.features.sessions.title}</h3>
							<p>{t.features.sessions.desc}</p>
						</div>
					</article>
				</div>

				<div class="sec-strip">
					<span>{t.features.securityNote}</span>
					<div class="sec-links">
						<a href={links.security}>{t.features.securityLink} →</a>
						<a href={links.selfHost}>{t.features.selfHostLink} →</a>
					</div>
				</div>
			</div>
		</section>

		<!-- Band 4: Dual Closing Split (Install + No SDK) -->
		<section class="band band-surface" id="start">
			<div class="shell closing-grid">
				<!-- Left: Install -->
				<div class="closing-col">
					<h2>{t.closing.installTitle}</h2>
					<div class="cmd-box">
						<div class="cmd-head">
							<div class="os-tabs" role="tablist" aria-label="Operating system">
								<button
									type="button"
									role="tab"
									class="os-tab"
									aria-selected={os === 'unix'}
									onclick={() => ((os = 'unix'), (copyState = 'idle'))}
								>{t.closing.unix}</button>
								<button
									type="button"
									role="tab"
									class="os-tab"
									aria-selected={os === 'windows'}
									onclick={() => ((os = 'windows'), (copyState = 'idle'))}
								>{t.closing.windows}</button>
							</div>
							<button type="button" class="copy-btn" aria-live="polite" onclick={copyInstall}>
								{#if copyState === 'copied'}
									{t.closing.copied}
								{:else if copyState === 'failed'}
									{t.closing.copyFail}
								{:else}
									{t.closing.copy}
								{/if}
							</button>
						</div>
						<pre class="cmd-code"><code>{INSTALL[os]}</code></pre>
					</div>

					<div class="install-meta">
						<span>{t.closing.installNote}</span>
						<a href={links.usage}>{t.closing.allCli} →</a>
					</div>

					<div class="quick-cmds">
						{#each t.closing.quickCmds as [cmd, gloss] (cmd)}
							<div class="q-item">
								<code>{cmd}</code>
								<span>{gloss}</span>
							</div>
						{/each}
					</div>
				</div>

				<!-- Right: Developers / No SDK -->
				<div class="closing-col" id="developers">
					<h2>{t.closing.devTitle}</h2>
					<p class="band-lead">{t.closing.devLead}</p>

					<ul class="res-list">
						<li>
							<a href="/llms.txt">
								<code>{t.closing.resources[0].name}</code>
								<span>{t.closing.resources[0].desc}</span>
							</a>
						</li>
						<li>
							<a href={links.minimal}>
								<code>{t.closing.resources[1].name}</code>
								<span>{t.closing.resources[1].desc}</span>
							</a>
						</li>
						<li>
							<a href={links.protocol}>
								<code>{t.closing.resources[2].name}</code>
								<span>{t.closing.resources[2].desc}</span>
							</a>
						</li>
						<li>
							<a href={links.clients}>
								<code>{t.closing.resources[3].name}</code>
								<span>{t.closing.resources[3].desc}</span>
							</a>
						</li>
						<li>
							<a href={links.genui}>
								<code>{t.closing.resources[4].name}</code>
								<span>{t.closing.resources[4].desc}</span>
							</a>
						</li>
					</ul>
				</div>
			</div>
		</section>
	</main>

	<!-- Footer -->
	<footer class="foot">
		<div class="shell foot-inner">
			<div class="foot-brand">
				<LogoMark size={18} />
				<span>webacp</span>
				<span class="foot-dot" aria-hidden="true">·</span>
				<span class="foot-license">{t.footer.license}</span>
			</div>
			<div class="foot-links">
				<a href="/app">{t.footer.demo}</a>
				<a href="/llms.txt">llms.txt</a>
				<a href={links.usage}>{t.footer.usage}</a>
				<a href={links.protocol}>{t.footer.protocol}</a>
				<a href={links.security}>{t.footer.security}</a>
				<a href={links.selfHost}>{t.footer.selfHost}</a>
				<a href={GITHUB}>{t.footer.github}</a>
			</div>
		</div>
	</footer>
</div>

<style>
	.landing {
		--paper: #fafaf8;
		--surface: #f2f2ee;
		--ink: #0e1014;
		--slate: #565b66;
		--rule: #dcdcd5;
		--rule-strong: #c2c2b9;
		--klein: #0038ff;
		--klein-hover: #002cd1;
		--klein-tint: #edf1ff;
		--term-bg: #121419;
		--term-bar: #1a1d24;
		--term-border: #2a2e38;
		--term-fg: #eceef2;
		--term-dim: #8b92a1;
		--ok: #26a16b;
		--sans: 'Helvetica Neue', 'Neue Haas Grotesk Display Pro', -apple-system, BlinkMacSystemFont,
			'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', system-ui, sans-serif;
		--mono-face: 'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace;

		min-height: 100vh;
		background: var(--paper);
		color: var(--ink);
		font-family: var(--sans);
		font-size: 16px;
		line-height: 1.55;
		-webkit-font-smoothing: antialiased;
	}

	@media (prefers-color-scheme: dark) {
		.landing {
			--paper: #101114;
			--surface: #16181d;
			--ink: #f3f3ef;
			--slate: #9ca1ad;
			--rule: #262932;
			--rule-strong: #3b404d;
			--klein: #4f7bff;
			--klein-hover: #6c91ff;
			--klein-tint: #18213d;
			--term-bg: #0a0b0e;
			--term-bar: #13151a;
			--term-border: #242833;
		}
	}

	.landing *,
	.landing *::before,
	.landing *::after {
		box-sizing: border-box;
	}

	.landing a {
		color: inherit;
		text-decoration: none;
	}

	.landing a:focus-visible,
	.landing button:focus-visible {
		outline: 2px solid var(--klein);
		outline-offset: 2px;
	}

	.shell {
		max-width: 1180px;
		margin: 0 auto;
		padding: 0 clamp(20px, 4vw, 44px);
	}

	/* Sticky Topbar */
	.topbar {
		position: sticky;
		top: 0;
		z-index: 40;
		border-bottom: 1px solid var(--rule);
		background: color-mix(in srgb, var(--paper) 90%, transparent);
		backdrop-filter: blur(12px);
		-webkit-backdrop-filter: blur(12px);
	}

	.topbar-inner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 20px;
		height: 62px;
	}

	.brand {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		font-weight: 650;
		font-size: 17.5px;
		letter-spacing: -0.03em;
		color: var(--ink);
	}

	.nav-right {
		display: flex;
		align-items: center;
		gap: 26px;
	}

	.nav-links {
		display: flex;
		align-items: center;
		gap: 22px;
		font-size: 14px;
		color: var(--slate);
	}

	.nav-links a:hover {
		color: var(--ink);
	}

	.lang-switch {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 3px 8px;
		border: 1px solid var(--rule);
		border-radius: 3px;
		font-family: var(--mono-face);
		font-size: 12px;
	}

	.lang-btn {
		border: none;
		background: transparent;
		color: var(--slate);
		padding: 2px 4px;
		font: inherit;
		font-weight: 500;
		cursor: pointer;
	}

	.lang-btn[aria-pressed='true'] {
		color: var(--ink);
		font-weight: 700;
	}

	.lang-sep {
		color: var(--rule-strong);
	}

	/* Band 1: Hero + Interactive Product Diorama */
	.hero-band {
		border-bottom: 1px solid var(--rule);
	}

	.hero-shell {
		min-height: min(calc(100svh - 63px), 840px);
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		padding-top: clamp(36px, 6vh, 72px);
		padding-bottom: 24px;
		gap: clamp(36px, 6vh, 64px);
	}

	.hero-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.02fr) minmax(0, 0.98fr);
		gap: clamp(32px, 5vw, 60px);
		align-items: center;
	}

	.hero-copy,
	.scene {
		min-width: 0;
	}

	.eyebrow {
		margin: 0 0 18px;
		font-family: var(--mono-face);
		font-size: 11.5px;
		letter-spacing: 0.11em;
		text-transform: uppercase;
		color: var(--slate);
	}

	.hero-copy h1 {
		margin: 0 0 20px;
		font-size: clamp(36px, 3.9vw, 54px);
		line-height: 1.04;
		letter-spacing: -0.04em;
		font-weight: 600;
		color: var(--ink);
	}

	.landing[lang='zh'] .hero-copy h1 {
		font-size: clamp(32px, 3.8vw, 52px);
		line-height: 1.15;
		letter-spacing: -0.02em;
	}

	.hero-copy h1 span {
		display: block;
	}

	.period {
		display: inline !important;
		color: var(--klein);
	}

	.hero-lead {
		margin: 0;
		font-size: clamp(16.5px, 1.55vw, 19px);
		line-height: 1.55;
		color: var(--slate);
		text-wrap: balance;
	}

	.cta-row {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
		margin-top: 30px;
	}

	.btn-primary,
	.btn-secondary {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: 46px;
		padding: 0 22px;
		font-size: 14.5px;
		font-weight: 600;
		border-radius: 3px;
		transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
	}

	.landing .btn-primary {
		background: var(--klein);
		color: #ffffff;
		border: 1px solid var(--klein);
	}

	.landing .btn-primary:hover {
		background: var(--klein-hover);
		border-color: var(--klein-hover);
		color: #ffffff;
	}

	.landing .btn-secondary {
		background: transparent;
		color: var(--ink);
		border: 1px solid var(--rule-strong);
	}

	.landing .btn-secondary:hover {
		border-color: var(--ink);
	}

	/* Live Dual-Device Diorama */
	.scene {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.scene-caption {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-family: var(--mono-face);
		font-size: 11.5px;
		color: var(--slate);
	}

	.live-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--klein);
		display: inline-block;
		flex-shrink: 0;
	}

	.scene-stage {
		display: flex;
		flex-direction: column;
		gap: 0;
	}

	.term-win {
		background: var(--term-bg);
		color: var(--term-fg);
		border: 1px solid var(--term-border);
		border-radius: 5px;
		overflow: hidden;
		font-family: var(--mono-face);
		font-size: 12.5px;
	}

	.term-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 9px 14px;
		background: var(--term-bar);
		border-bottom: 1px solid var(--term-border);
	}

	.dots {
		display: inline-flex;
		gap: 6px;
	}

	.dots i {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: #3a3f4b;
		display: block;
	}

	.term-title {
		font-size: 11.5px;
		color: var(--term-dim);
	}

	.term-body {
		padding: 15px 16px;
		display: flex;
		flex-direction: column;
		gap: 7px;
		min-height: 118px;
	}

	.t-line {
		display: flex;
		align-items: center;
		gap: 8px;
		line-height: 1.45;
		word-break: break-word;
	}

	.t-dim {
		color: var(--term-dim);
	}

	.t-ok {
		color: #4cc38a;
	}

	.t-blue {
		color: #7c9eff;
	}

	.t-cmd {
		color: #ffffff;
		font-weight: 600;
	}

	.t-warn {
		color: #ff8080;
	}

	.t-wait {
		color: #e5b869;
	}

	.t-pulse {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: #e5b869;
		animation: pulse 1.8s ease-in-out infinite;
	}

	.scene-bridge {
		display: flex;
		align-items: center;
		justify-content: center;
		height: 30px;
		position: relative;
	}

	.scene-bridge::before {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		left: 50%;
		width: 1px;
		background: var(--rule-strong);
	}

	.scene-bridge span {
		position: relative;
		z-index: 1;
		padding: 2px 10px;
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		color: var(--slate);
		font-family: var(--mono-face);
		font-size: 11px;
		font-weight: 600;
		border-radius: 999px;
		transition: background-color 180ms ease, color 180ms ease, border-color 180ms ease;
	}

	.scene-bridge.flashing span {
		background: var(--klein);
		border-color: var(--klein);
		color: #ffffff;
	}

	.phone-card {
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		border-radius: 5px;
		overflow: hidden;
		box-shadow: 0 10px 28px rgb(0 0 0 / 0.06);
	}

	.phone-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 9px 14px;
		background: var(--surface);
		border-bottom: 1px solid var(--rule);
		font-family: var(--mono-face);
		font-size: 11.5px;
	}

	.phone-dev {
		color: var(--ink);
		font-weight: 600;
	}

	.phone-e2e {
		padding: 1px 7px;
		background: var(--klein-tint);
		color: var(--klein);
		border-radius: 2px;
		font-size: 11px;
		font-weight: 600;
	}

	.phone-body {
		padding: 14px 16px 16px;
		display: flex;
		flex-direction: column;
		gap: 11px;
	}

	.p-user {
		align-self: flex-end;
		padding: 7px 12px;
		background: var(--surface);
		border: 1px solid var(--rule);
		border-radius: 4px;
		font-size: 13.5px;
		color: var(--ink);
	}

	.perm-box {
		border: 1px solid var(--rule-strong);
		border-left: 3px solid var(--klein);
		padding: 12px 14px;
		background: var(--paper);
		border-radius: 3px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.perm-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
	}

	.perm-title {
		font-size: 13px;
		font-weight: 600;
		color: var(--ink);
	}

	.perm-tag {
		font-family: var(--mono-face);
		font-size: 11px;
		font-weight: 600;
		padding: 1px 7px;
		border-radius: 2px;
	}

	.perm-tag.ok {
		background: color-mix(in srgb, var(--ok) 14%, transparent);
		color: var(--ok);
	}

	.perm-tag.no {
		background: color-mix(in srgb, #d63333 14%, transparent);
		color: #c92a2a;
	}

	.perm-cmd {
		font-family: var(--mono-face);
		font-size: 12.5px;
		padding: 6px 9px;
		background: var(--surface);
		border-radius: 2px;
		color: var(--ink);
		display: block;
	}

	.perm-actions {
		display: flex;
		gap: 8px;
		margin-top: 2px;
	}

	.perm-allow,
	.perm-reject {
		height: 32px;
		padding: 0 14px;
		font: inherit;
		font-size: 13px;
		font-weight: 600;
		border-radius: 3px;
		cursor: pointer;
	}

	.perm-allow {
		background: var(--klein);
		color: #ffffff;
		border: 1px solid var(--klein);
	}

	.perm-allow:hover {
		background: var(--klein-hover);
	}

	.perm-reject {
		background: transparent;
		color: var(--slate);
		border: 1px solid var(--rule-strong);
	}

	.perm-reject:hover {
		color: var(--ink);
		border-color: var(--ink);
	}

	.p-reply {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		font-size: 13.5px;
		color: var(--ink);
	}

	.replay-btn {
		border: 1px solid var(--rule-strong);
		background: transparent;
		color: var(--slate);
		font-family: var(--mono-face);
		font-size: 11.5px;
		padding: 3px 9px;
		border-radius: 2px;
		cursor: pointer;
		flex-shrink: 0;
	}

	.replay-btn:hover {
		color: var(--ink);
		border-color: var(--ink);
	}

	/* Agents Roster */
	.agents-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 10px 24px;
		padding-top: 18px;
		border-top: 1px solid var(--rule);
	}

	.agents-label {
		font-family: var(--mono-face);
		font-size: 11.5px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--slate);
	}

	.agents-list {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 20px;
		list-style: none;
		margin: 0;
		padding: 0;
		font-size: 13.5px;
		font-weight: 500;
		color: var(--ink);
	}

	/* Bands (natural breathing, zero awkward dead air) */
	.band {
		padding: clamp(64px, 9vh, 112px) 0;
		border-bottom: 1px solid var(--rule);
	}

	.band-surface {
		background: var(--surface);
	}

	.band h2,
	.section-h2 {
		margin: 0 0 10px;
		font-size: clamp(26px, 3.2vw, 38px);
		line-height: 1.12;
		letter-spacing: -0.03em;
		font-weight: 600;
		color: var(--ink);
		text-wrap: balance;
	}

	.landing[lang='zh'] .band h2,
	.landing[lang='zh'] .section-h2 {
		letter-spacing: -0.02em;
		line-height: 1.22;
	}

	.band-lead {
		margin: 0;
		font-size: 16px;
		color: var(--slate);
		text-wrap: pretty;
	}

	/* Band 2: Horizontal Blind-Relay Pipeline */
	.band-head {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: 20px 32px;
		margin-bottom: 32px;
	}

	.wire-tabs {
		display: inline-flex;
		gap: 6px;
	}

	.wire-tab {
		height: 36px;
		padding: 0 16px;
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		color: var(--slate);
		font: inherit;
		font-size: 13.5px;
		font-weight: 500;
		border-radius: 3px;
		cursor: pointer;
	}

	.wire-tab:hover {
		color: var(--ink);
		border-color: var(--ink);
	}

	.wire-tab[aria-selected='true'] {
		background: var(--ink);
		color: var(--paper);
		border-color: var(--ink);
	}

	.pipeline {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 36px minmax(0, 1fr) 36px minmax(0, 1fr);
		align-items: stretch;
	}

	.pipe-node {
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		border-radius: 4px;
		padding: 18px 20px;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: 12px;
		min-width: 0;
	}

	.pipe-relay {
		border-style: dashed;
		background: transparent;
	}

	.pipe-local {
		background: var(--term-bg);
		border-color: var(--term-border);
		color: var(--term-fg);
	}

	.pipe-local .pipe-name {
		color: var(--term-fg);
	}

	.pipe-local .pipe-meta {
		color: var(--term-dim);
	}

	.pipe-local .pipe-body {
		color: var(--term-fg);
	}

	.pipe-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}

	.pipe-name {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font-family: var(--mono-face);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--ink);
	}

	.pipe-meta {
		font-family: var(--mono-face);
		font-size: 11.5px;
		color: var(--slate);
		white-space: nowrap;
	}

	.pipe-badge {
		font-family: var(--mono-face);
		font-size: 11px;
		padding: 1px 7px;
		background: var(--klein-tint);
		color: var(--klein);
		border-radius: 2px;
		white-space: nowrap;
	}

	.pipe-body {
		font-size: 14.5px;
		line-height: 1.5;
		color: var(--ink);
		word-break: break-word;
	}

	.pipe-body.mono {
		font-family: var(--mono-face);
		font-size: 12.5px;
		color: var(--slate);
	}

	.pipe-link {
		display: flex;
		align-items: center;
		justify-content: center;
		font-family: var(--mono-face);
		font-size: 14px;
		color: var(--klein);
	}

	.steps-strip {
		list-style: none;
		margin: 34px 0 0;
		padding: 26px 0 0;
		border-top: 1px solid var(--rule);
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 24px 32px;
	}

	.steps-strip li {
		display: flex;
		align-items: baseline;
		gap: 12px;
	}

	.step-n {
		font-family: var(--mono-face);
		font-size: 13px;
		font-weight: 700;
		color: var(--klein);
		flex-shrink: 0;
	}

	.steps-strip strong {
		display: block;
		font-size: 15px;
		font-weight: 600;
		color: var(--ink);
		margin-bottom: 3px;
	}

	.steps-strip span {
		font-size: 14px;
		color: var(--slate);
		line-height: 1.5;
		text-wrap: pretty;
	}

	/* Band 3: Visual Bento Cards */
	.section-h2 {
		margin-bottom: 28px;
	}

	.bento {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 20px;
	}

	.bento-card {
		border: 1px solid var(--rule-strong);
		border-radius: 4px;
		background: var(--paper);
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}

	.bento-art {
		height: 148px;
		padding: 18px 20px;
		background: var(--surface);
		border-bottom: 1px solid var(--rule);
		display: flex;
		flex-direction: column;
		justify-content: center;
	}

	/* Art 1: Voice Waveform */
	.art-voice {
		align-items: center;
		gap: 14px;
	}

	.wave {
		height: 62px;
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.wave-bar {
		width: 4px;
		border-radius: 2px;
		background: var(--rule-strong);
		display: block;
	}

	.wave-bar.accent {
		background: var(--klein);
	}

	.art-chip {
		font-family: var(--mono-face);
		font-size: 11px;
		letter-spacing: 0.06em;
		color: var(--slate);
	}

	/* Art 2: Origin Isolation */
	.art-iso {
		flex-direction: row;
		align-items: center;
		gap: 10px;
	}

	.iso-box {
		flex: 1;
		min-width: 0;
		padding: 12px 10px;
		border-radius: 3px;
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.iso-sandbox {
		border-style: dashed;
		border-color: var(--klein);
		background: var(--klein-tint);
	}

	.iso-host {
		font-family: var(--mono-face);
		font-size: 11px;
		font-weight: 600;
		color: var(--ink);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.iso-sandbox .iso-host {
		color: var(--klein);
	}

	.iso-sub {
		font-size: 11.5px;
		color: var(--slate);
	}

	.iso-wall {
		width: 2px;
		height: 54px;
		background: var(--ink);
		opacity: 0.25;
		flex-shrink: 0;
	}

	/* Art 3: Parallel Sessions */
	.art-sessions {
		gap: 8px;
	}

	.sess-row {
		display: grid;
		grid-template-columns: 8px auto 1fr;
		align-items: center;
		gap: 8px;
		padding: 6px 10px;
		background: var(--paper);
		border: 1px solid var(--rule);
		border-radius: 3px;
		font-family: var(--mono-face);
		font-size: 11.5px;
	}

	.sess-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--slate);
	}

	.sess-dot.live {
		background: var(--ok);
	}

	.sess-dot.parked {
		background: var(--klein);
	}

	.sess-name {
		font-weight: 600;
		color: var(--ink);
	}

	.sess-detail {
		text-align: right;
		color: var(--slate);
		font-size: 11px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.bento-copy {
		padding: 18px 20px 20px;
	}

	.bento-copy h3 {
		margin: 0 0 6px;
		font-size: 17px;
		letter-spacing: -0.02em;
		font-weight: 600;
	}

	.bento-copy p {
		margin: 0;
		font-size: 14.5px;
		line-height: 1.55;
		color: var(--slate);
		text-wrap: pretty;
	}

	.sec-strip {
		margin-top: 26px;
		padding-top: 20px;
		border-top: 1px solid var(--rule);
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 10px 24px;
		font-size: 14px;
		color: var(--slate);
	}

	.sec-links {
		display: flex;
		flex-wrap: wrap;
		gap: 22px;
		font-weight: 600;
		color: var(--klein);
	}

	.sec-links a:hover {
		text-decoration: underline;
	}

	/* Band 4: Closing Split (Install + Developers) */
	.closing-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
		gap: clamp(36px, 6vw, 72px);
		align-items: start;
	}

	.closing-col {
		min-width: 0;
	}

	.cmd-box {
		margin-top: 20px;
		border: 1px solid var(--rule-strong);
		border-radius: 4px;
		overflow: hidden;
		background: var(--paper);
	}

	.cmd-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px 8px 12px;
		border-bottom: 1px solid var(--rule);
		background: var(--surface);
	}

	.os-tabs {
		display: flex;
		gap: 6px;
	}

	.os-tab {
		border: none;
		background: transparent;
		color: var(--slate);
		font-family: var(--mono-face);
		font-size: 12px;
		font-weight: 500;
		padding: 5px 10px;
		border-radius: 2px;
		cursor: pointer;
	}

	.os-tab[aria-selected='true'] {
		background: var(--ink);
		color: var(--paper);
	}

	.copy-btn {
		border: 1px solid var(--rule-strong);
		background: var(--paper);
		color: var(--ink);
		font-family: var(--mono-face);
		font-size: 12px;
		font-weight: 600;
		padding: 5px 12px;
		border-radius: 2px;
		cursor: pointer;
	}

	.copy-btn:hover {
		border-color: var(--ink);
	}

	.cmd-code {
		margin: 0;
		padding: 18px 18px;
		font-family: var(--mono-face);
		font-size: 14px;
		color: var(--ink);
		overflow-x: auto;
	}

	.install-meta {
		margin-top: 12px;
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px 16px;
		font-size: 13.5px;
		color: var(--slate);
	}

	.install-meta a {
		color: var(--klein);
		font-weight: 600;
	}

	.install-meta a:hover {
		text-decoration: underline;
	}

	.quick-cmds {
		margin-top: 18px;
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
	}

	.q-item {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		padding: 6px 11px;
		border: 1px solid var(--rule);
		background: var(--paper);
		border-radius: 3px;
		font-size: 12.5px;
	}

	.q-item code {
		font-family: var(--mono-face);
		font-weight: 600;
		color: var(--ink);
	}

	.q-item span {
		color: var(--slate);
	}

	.res-list {
		list-style: none;
		margin: 22px 0 0;
		padding: 0;
		border-top: 1px solid var(--rule-strong);
	}

	.res-list li {
		border-bottom: 1px solid var(--rule);
	}

	.res-list a {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 4px 16px;
		padding: 12px 0;
	}

	.res-list code {
		font-family: var(--mono-face);
		font-size: 13.5px;
		font-weight: 600;
		color: var(--klein);
	}

	.res-list span {
		font-size: 14px;
		color: var(--slate);
	}

	.res-list a:hover code {
		text-decoration: underline;
	}

	.res-list a:hover span {
		color: var(--ink);
	}

	/* Footer */
	.foot {
		background: var(--paper);
		padding: 26px 0;
	}

	.foot-inner {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 12px 24px;
		font-size: 13.5px;
		color: var(--slate);
	}

	.foot-brand {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		color: var(--ink);
		font-weight: 600;
	}

	.foot-dot,
	.foot-license {
		color: var(--slate);
		font-weight: 400;
	}

	.foot-links {
		display: flex;
		flex-wrap: wrap;
		gap: 10px 20px;
	}

	.foot-links a:hover {
		color: var(--ink);
	}

	@keyframes pulse {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.25;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.t-pulse {
			animation: none;
		}
	}

	/* Responsive */
	@media (max-width: 980px) {
		.hero-grid,
		.closing-grid,
		.bento {
			grid-template-columns: minmax(0, 1fr);
		}
		.pipeline {
			grid-template-columns: minmax(0, 1fr);
		}
		.pipe-link {
			height: 28px;
		}
		.steps-strip {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	@media (max-width: 680px) {
		.nav-links {
			gap: 14px;
			font-size: 13px;
		}
		.nav-right {
			gap: 12px;
		}
	}

	@media (max-width: 460px) {
		.nav-links a:nth-child(2),
		.nav-links a:nth-child(3) {
			display: none;
		}
	}
</style>
