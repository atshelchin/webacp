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

	type AgentBrand = {
		id: string;
		name: string;
		brand: string;
		viewBox: string;
		fillRule?: 'evenodd';
		paths: { d: string; opacity?: number; fillRule?: 'evenodd' }[];
		rects?: { x: number; y: number; width: number; height: number; rx: number; transform: string }[];
	};

	const AGENTS: AgentBrand[] = [
		{
			id: 'claude',
			name: 'Claude Code',
			brand: '#d97757',
			viewBox: '0 0 24 24',
			paths: [
				{
					d: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'
				}
			]
		},
		{
			id: 'codex',
			name: 'Codex',
			brand: '#10a37f',
			viewBox: '0 0 24 24',
			paths: [
				{
					d: 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'
				}
			]
		},
		{
			id: 'antigravity',
			name: 'Antigravity',
			brand: '#3186ff',
			viewBox: '12 14 88 86',
			paths: [
				{
					d: 'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z'
				}
			]
		},
		{
			id: 'opencode',
			name: 'OpenCode',
			brand: 'var(--ink)',
			viewBox: '96 96 320 320',
			paths: [
				{ d: 'M320 224V352H192V224H320Z', opacity: 0.35 },
				{ d: 'M384 416H128V96H384V416ZM320 160H192V352H320V160Z', fillRule: 'evenodd' }
			]
		},
		{
			id: 'goose',
			name: 'goose',
			brand: 'var(--ink)',
			viewBox: '108 107 388 388',
			paths: [
				{
					d: 'M455.145 485.687C473.786 481.639 493.559 470.622 493.559 470.622L458.952 442.115C441.844 428.034 427.282 411.116 415.898 392.108C400.167 365.845 378.431 343.683 352.485 327.445L339.813 320.066C335.471 317.048 332.444 312.344 332.013 307.037C331.737 303.615 332.557 300.556 334.47 297.864C341.068 288.564 375.172 248.097 381.422 242.926C389.471 236.273 398.44 230.739 406.761 224.403C407.944 223.501 409.131 222.604 410.3 221.689C410.341 221.648 410.4 221.616 410.436 221.58C413.106 219.472 415.626 217.233 417.629 214.578C424.862 206.202 426.62 198.797 427.051 195.52C426.072 192.366 423.153 185.314 415.018 177.179C420.117 177.492 426.29 181.525 431.887 186.27C435.644 180.265 439.578 173.92 443.507 167.562C446.131 163.315 442.238 160.138 442.129 160.039L442.107 160.034C442.107 160.034 442.107 160.016 442.102 160.012C442.002 159.903 438.825 156.01 434.588 158.634C425.528 164.24 416.473 169.851 408.42 174.949C408.42 174.949 398.875 174.75 387.572 184.512C384.912 186.52 382.673 189.039 380.57 191.704C380.529 191.745 380.493 191.799 380.461 191.84C379.541 193.005 378.644 194.192 377.747 195.38C371.406 203.705 365.877 212.67 359.224 220.719C354.057 226.973 313.586 261.072 304.286 267.671C301.594 269.584 298.539 270.408 295.113 270.127C289.811 269.701 285.102 266.669 282.083 262.328L274.705 249.656C258.467 223.701 236.305 201.974 210.042 186.243C191.034 174.859 174.12 160.292 160.035 143.188L131.519 108.581C131.519 108.581 120.497 128.35 116.454 146.995C122.078 153.834 136.749 170.807 153.826 183.769C135.466 175.135 121.893 168.459 111.188 162.876C109.538 175.085 110.182 193.549 111.881 207.848C123.47 212.919 143.202 220.732 163.289 224.884C147.222 228.641 129.597 229.325 115.987 229.058C118.385 237.909 121.72 246.937 126.207 256.019C128.115 260.22 130.204 264.322 132.461 268.337C139.663 270.318 167.939 274.437 182.985 271.056C168.016 276.4 142.885 285.378 142.885 285.378C162.187 309.393 183.52 328.931 183.52 328.931C215.969 311.483 223.366 309.099 247.703 293.182C208.292 325.251 198.063 338.344 187 351.8L179.291 362.618C175.285 368.238 171.809 374.207 168.904 380.465C159.183 401.381 145.423 445.949 145.423 445.949C142.967 453.717 148.659 459.41 156.2 456.727C156.2 456.727 200.76 442.967 221.684 433.246C227.939 430.336 233.917 426.86 239.532 422.858L250.35 415.149C253.98 412.163 257.588 409.235 261.549 405.782C261.549 405.782 288.782 438.045 316.776 459.269C316.776 459.269 325.755 434.139 331.098 419.169C327.712 434.22 331.832 462.496 333.817 469.693C337.823 471.95 341.934 474.039 346.135 475.947C355.222 480.438 364.245 483.77 373.097 486.167C372.834 472.553 373.514 454.932 377.271 438.866C381.422 458.952 389.231 478.689 394.307 490.273C408.605 491.973 427.069 492.616 439.279 490.966C433.695 480.262 427.019 466.679 418.386 448.329C431.347 465.406 448.32 480.076 455.159 485.7L455.145 485.687Z'
				}
			]
		},
		{
			id: 'grok',
			name: 'Grok Build',
			brand: 'var(--ink)',
			viewBox: '0 0 24 24',
			fillRule: 'evenodd',
			paths: [
				{
					d: 'M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815'
				}
			]
		},
		{
			id: 'deepseek',
			name: 'DeepSeek Harness',
			brand: '#4d6bfe',
			viewBox: '0 0 24 24',
			fillRule: 'evenodd',
			paths: [
				{
					d: 'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z'
				}
			]
		},
		{
			id: 'codebuddy',
			name: 'WorkBuddy Code',
			brand: '#0ba58b',
			viewBox: '0 1.5 47 46',
			paths: [
				{
					fillRule: 'evenodd',
					d: 'M27.6897 3.3426C28.057 3.01322 28.0795 2.99983 28.3485 2.98366C28.7851 2.95177 29.1858 3.16107 29.8664 3.78072C31.4566 5.22574 33.6703 8.19724 35.047 10.7343L35.5796 11.7191L36.3309 12.0927C37.0562 12.4593 38.2459 13.2111 38.7428 13.614C38.9673 13.7997 38.9992 13.8032 39.2326 13.7124C40.2872 13.3017 41.7982 13.846 43.1307 15.1244C44.3302 16.274 45.479 18.2384 45.9191 19.8778C45.9833 20.1417 46.0683 20.709 46.0994 21.1314C46.1997 22.6144 45.7243 23.7986 44.8085 24.3349C44.6213 24.443 44.6085 24.4725 44.6137 24.939C44.6559 27.1604 44.0571 29.3777 42.8543 31.54C41.4965 33.9678 39.0794 36.4798 35.8073 38.846C34.0502 40.1247 29.8918 42.5469 28.0122 43.3973C23.5096 45.4244 19.8999 46.2022 16.7645 45.8181C14.8943 45.5915 12.7771 44.8611 11.5246 44.0137C11.1951 43.786 11.1428 43.7719 10.8909 43.8439C9.55017 44.2289 7.79442 43.4374 6.30272 41.7817C5.70771 41.1197 4.74709 39.4939 4.43575 38.6241C3.71569 36.5887 3.85859 34.752 4.81783 33.6551C5.0657 33.3725 5.07387 33.3607 5.01972 32.8856C4.93033 32.1079 4.88982 30.9566 4.93066 30.2138L4.96343 29.5205L3.92091 27.6777C2.3078 24.8074 1.28326 22.3968 0.887982 20.5554C0.679402 19.546 0.692781 19.0981 0.949061 18.7667C1.10529 18.5666 1.61622 18.3594 2.23252 18.2455C3.78518 17.9729 7.17203 18.2198 10.9394 18.885L11.3303 18.9525L12.1903 18.1921C13.6179 16.9275 14.5665 16.2176 16.315 15.1274C18.1373 13.9872 20.1943 13.0498 22.5103 12.3071L23.2533 12.0687L23.6615 10.9964C25.1239 7.13587 26.6218 4.28969 27.6897 3.3426ZM15.4393 23.1261C13.7864 24.0804 12.9602 24.5582 12.3529 25.093C9.89364 27.2585 8.9738 30.6888 10.0208 33.7938C10.2794 34.5606 10.7568 35.387 11.7111 37.0398C12.6653 38.6926 13.1424 39.5194 13.6771 40.1267C15.8426 42.5859 19.2732 43.5045 22.3783 42.4574C23.145 42.1989 23.972 41.7223 25.6248 40.768L35.1333 35.2783C36.7862 34.324 37.6124 33.8462 38.2196 33.3114C40.6789 31.1459 41.5988 27.7156 40.5518 24.6105C40.2932 23.8438 39.8157 23.0174 38.8615 21.3646C37.9072 19.7117 37.4302 18.885 36.8955 18.2777C34.7299 15.8185 31.2993 14.8999 28.1943 15.947C27.4275 16.2055 26.6006 16.6821 24.9478 17.6364L15.4393 23.1261Z'
				}
			],
			rects: [
				{ x: 15.8816, y: 30.0273, width: 4.00904, height: 8.32646, rx: 2.00452, transform: 'rotate(-30 15.8816 30.0273)' },
				{ x: 26.6978, y: 23.7812, width: 4.00904, height: 8.32646, rx: 2.00452, transform: 'rotate(-30 26.6978 23.7812)' }
			]
		}
	];

	const WAVE_BARS = [24, 46, 72, 38, 86, 62, 94, 54, 78, 42, 66, 34, 52, 22];

	const COPY = {
		en: {
			title: 'webacp — Your local coding agents, from any browser or phone',
			description:
				'Control the coding agents running on your computer from any browser or phone. End-to-end encrypted, zero open ports, using your local files and subscriptions.',
			nav: { demo: 'Workspace', pricing: 'Pricing', protocol: 'Protocol', github: 'GitHub' },
			hero: {
				eyebrow: 'End-to-End Encrypted · Outbound Only · Zero Open Ports',
				h1Line1: 'Your local coding agents,',
				h1Line2: 'from any browser or phone',
				lead: 'Your code, SSH keys, and MCP setup stay on disk, running on the subscriptions you already pay for. Step away from your desk and approve commands, inspect diffs, or read files from your phone.',
				ctaPrimary: 'Open Workspace',
				ctaSecondary: 'Install CLI',
				ctaNote: 'Workspace generates a one-line install & connect command — or try the live card on the right.',
				agentsLabel: 'Auto-detected locally',
				scene: {
					interactiveHint: 'Live interactive preview · click "Allow once" below',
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
				heading: 'No open ports. Blind relay.',
				lead: 'Your computer dials out over TLS. The relay forwards ciphertext it can never read.',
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
						browserBody: 'Check code 482 917 · Non-extractable Ed25519 key',
						relayBody: 'POST /v1/pair · commit: 8f3a9c41e2b0…',
						computerMeta: 'webacp pair',
						computerBody: 'Approve webacp.dev? [482 917] → y'
					},
					prompt: {
						browserMeta: 'session/prompt',
						browserBody: '"Fix flaky retry test in auth.rs"',
						relayBody: '{"method":"_webacp/e2e","params":{"n":4,"c":"a9F2kL8xQ0mV9_pR…"}}',
						computerMeta: 'Claude Code',
						computerBody: 'Runs locally in ~/code/webacp on your existing plan'
					},
					approve: {
						browserMeta: 'Permission card',
						browserBody: 'cargo test auth_retry → Allow once',
						relayBody: '{"method":"_webacp/e2e","params":{"n":9,"c":"x4Q8mP3rT7nB1-wK…"}}',
						computerMeta: 'Local shell',
						computerBody: 'exit 0 in 0.42s · streamed encrypted'
					}
				},
				steps: [
					{
						n: '1',
						title: 'Install & start',
						desc: 'Open Workspace for a one-line setup command, or install the CLI below and run webacp up.'
					},
					{
						n: '2',
						title: 'Bind ownership',
						desc: 'Sign once with your key to auto-connect your devices, or verify a 6-digit pairing code in terminal.'
					},
					{
						n: '3',
						title: 'Pick up anywhere',
						desc: 'Open any desktop browser, or run webacp link and scan the QR code from your phone.'
					}
				],
				whyHeading: 'Compared with the usual workarounds',
				whyItems: [
					{
						alt: 'Phone SSH + tmux',
						diff: 'Typing in a tiny terminal gets old fast. You get tap-friendly approval cards, clean diffs, voice input, and side-by-side file views.'
					},
					{
						alt: 'Port tunnels + local Web UI',
						diff: 'Nothing listens on your LAN or a public URL. Your machine only dials out, and even a compromised relay sees only ciphertext.'
					},
					{
						alt: 'Cloud agent sandboxes',
						diff: 'Private repos, SSH keys, and local MCP servers stay on your disk, and you never pay a second cloud token bill.'
					}
				]
			},
			features: {
				heading: 'Leave your desk. Keep your local environment.',
				voice: {
					chip: 'CPU · ONNX · 10 LANGS',
					title: 'Local CPU voice, no speech APIs',
					desc: 'Speech recognition and streaming TTS run locally on your CPU in 10 languages, with natural barge-in and wake-word support.'
				},
				preview: {
					leftLabel: 'webacp.dev',
					leftNote: 'Paired origin',
					rightLabel: 'preview.webacp.dev',
					rightNote: 'Docs · Apps · 3D',
					title: 'Side-by-side docs & isolated previews',
					desc: 'Read PDFs and Office docs right beside chat; interactive HTML, charts, local data tools, and 3D models run on an isolated origin with .env and ~/.ssh blocked.'
				},
				sessions: {
					rows: [
						{ name: 'auth-retry', state: 'live', detail: 'Claude Code · MacBook' },
						{ name: 'design-audit', state: 'parked', detail: 'Codex · parked 2h' },
						{ name: 'api-bench', state: 'synced', detail: 'OpenCode · Mac mini' }
					],
					title: 'Sessions stay warm for 2 hours',
					desc: 'Switch networks or close tabs without interrupting a run. Transcripts, files, and memory live in plain local folders.'
				},
				securityNote:
					'Mandatory E2E encryption · Sensitive dotfiles (.env, ~/.ssh) blocked · Origin-locked device management',
				securityLink: 'Security model',
				selfHostLink: 'Self-host relay'
			},
			pricing: {
				heading: 'MIT open source. Pay only if you want our hosted relay.',
				lead: 'No token markup, no gated CLI features, and no password database.',
				free: {
					tag: 'SELF-HOST · MIT · FREE FOREVER',
					title: 'Run your own Cloudflare Worker relay',
					desc: 'The CLI, web workspace, protocol, and Rust/WASM relay Worker are 100% MIT open source. Deploy to your own free Cloudflare account in minutes and connect via 6-digit pairing codes or QR.',
					points: [
						'Every CLI feature included — multi-agent, local voice, docs, and sandboxed apps',
						'No membership check, no seat limits, and routing metadata stays in your own Cloudflare account'
					],
					cta: 'Read self-hosting guide →'
				},
				hosted: {
					tag: '7 DAYS FREE · THEN $10 / MO (10 USDC)',
					title: 'Official global relay & multi-device auto-connect',
					desc: 'Why sign with a key instead of email & password? With a password database, a compromised relay could mint a token and impersonate you. Signing device ownership once via sub3 (Passkey smart account or wallet) lets your computer verify every browser locally — even our relay cannot forge access.',
					points: [
						'No Cloudflare setup: phone and computers under the same key find each other automatically, with web push alerts and 1-click lost-device revocation',
						'7 days free, no credit card, never auto-charges — renew manually for 10 USDC/mo to fund the public relay, or switch --relay to self-hosted anytime'
					],
					cta: 'Start 7-day trial in Workspace →'
				}
			},
			closing: {
				installTitle: 'Connect in 30 seconds.',
				unix: 'macOS / Linux',
				windows: 'Windows',
				copy: 'Copy',
				copied: 'Copied',
				copyFail: 'Copy manually',
				installNote: 'Self-contained Rust binary · Installs to ~/.local/bin · SHA-256 verified · No sudo.',
				scriptLink: 'Inspect script',
				releasesLink: 'Releases & checksums',
				allCli: 'CLI docs',
				quickCmds: [
					['webacp pair <code>', 'Link page'],
					['webacp link', 'Phone QR'],
					['webacp service install', 'Auto-start']
				],
				devTitle: 'No SDK on purpose.',
				devLead:
					'Speak standard ACP JSON-RPC over WebSocket. Visitors bring their own agents and subscriptions — nothing to deploy on your backend and no token bill for your app.',
				resources: [
					{ name: 'webacp.dev/llms.txt', desc: 'Machine-readable agent integration guide (/llms-full.txt)' },
					{ name: 'examples/minimal/index.html', desc: 'Single-file HTML client (~595 lines, no build step)' },
					{ name: 'docs/PROTOCOL.en.md', desc: 'Wire specification and cryptographic test vectors' },
					{ name: 'clients/ts/', desc: 'Copy-ready browser client modules (keys, pairing, E2E)' },
					{ name: 'genui/', desc: 'Static-site generative UI powered by visitors’ own agents' }
				]
			},
			footer: {
				license: 'MIT Open Source',
				demo: 'Workspace',
				pricing: 'Pricing',
				usage: 'Usage',
				protocol: 'Protocol',
				security: 'Security',
				selfHost: 'Self-host',
				github: 'GitHub'
			}
		},
		zh: {
			title: 'webacp — 你电脑上的编程 Agent，手机与任意浏览器直连',
			description:
				'在手机或任意浏览器里直连你电脑上的编程 Agent。端到端加密、公网零监听端口、代码不离机，直接用你本机已有的目录、密钥与包月订阅。',
			nav: { demo: '工作台', pricing: '开源与定价', protocol: '协议', github: 'GitHub' },
			hero: {
				eyebrow: '端到端加密 · 纯出站连接 · 公网零监听端口',
				h1Line1: '你电脑上的编程 Agent，',
				h1Line2: '手机与浏览器直连',
				lead: '代码、私钥与 MCP 工具始终留在本机硬盘，直接花你原本就订了的包月额度。离开工位，也能在手机上放行命令、查看 Diff、分屏读文档或预览网页。',
				ctaPrimary: '打开工作台',
				ctaSecondary: '安装 CLI',
				ctaNote: '工作台可直接生成一行安装连接命令；也可先点右侧「仅此次允许」体验手机放行。',
				agentsLabel: '自动识别本机已装',
				scene: {
					interactiveHint: '实时交互预览 · 点击下方「仅此次允许」体验手机放行命令',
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
				heading: '不暴露端口，加密盲中继转发。',
				lead: '你的电脑主动向外发起 TLS 连接，中继只转发端到端密文，解不开任何内容。',
				tabs: [
					{ id: 'pair' as Stage, label: '配对' },
					{ id: 'prompt' as Stage, label: '对话' },
					{ id: 'approve' as Stage, label: '授权' }
				],
				nodes: {
					browser: '浏览器 / 手机',
					relay: '加密盲中继',
					relayTag: '仅见密文',
					computer: '你的电脑'
				},
				stages: {
					pair: {
						browserMeta: 'webacp.dev',
						browserBody: '校验码 482 917 · 不可导出 Ed25519 密钥',
						relayBody: 'POST /v1/pair · commit: 8f3a9c41e2b0…',
						computerMeta: 'webacp pair',
						computerBody: '批准 webacp.dev？[482 917] → y'
					},
					prompt: {
						browserMeta: 'session/prompt',
						browserBody: '「修复 auth.rs 重试测试」',
						relayBody: '{"method":"_webacp/e2e","params":{"n":4,"c":"a9F2kL8xQ0mV9_pR…"}}',
						computerMeta: 'Claude Code',
						computerBody: '直读本地 ~/code/webacp，沿用你现成的包月订阅'
					},
					approve: {
						browserMeta: '授权卡片',
						browserBody: 'cargo test auth_retry → 仅此次允许',
						relayBody: '{"method":"_webacp/e2e","params":{"n":9,"c":"x4Q8mP3rT7nB1-wK…"}}',
						computerMeta: '本地终端',
						computerBody: 'exit 0 (0.42s) · 密文实时回传'
					}
				},
				steps: [
					{ n: '1', title: '一行命令装好', desc: '打开工作台复制一键安装连接命令，或装好 CLI 后运行 webacp up。' },
					{ n: '2', title: '绑定设备主人', desc: '首次用私钥签名绑定后同身份设备自动直连；也可逐页核对终端 6 位校验码配对。' },
					{ n: '3', title: '换设备接着干', desc: '桌面浏览器随时接手，或终端运行 webacp link 用手机扫码随身操作。' }
				],
				whyHeading: '和常见做法相比',
				whyItems: [
					{
						alt: '手机 SSH + tmux',
						diff: '小屏敲终端太折腾。这里直接把命令审批、Diff 变更、语音输入和文档分屏做成顺手的触控界面。'
					},
					{
						alt: '内网穿透暴露 Web UI',
						diff: '不在公网或局域网开任何监听端口。电脑纯出站连盲中继，就算中继被黑也解不开一行源码。'
					},
					{
						alt: '云端编程沙箱 / 远程 VM',
						diff: '私有仓库、SSH 私钥和本机 MCP 环境全留在本机硬盘，直接用你现成的订阅额度，不交第二份算力钱。'
					}
				]
			},
			features: {
				heading: '离开工位，不离开本机环境。',
				voice: {
					chip: 'CPU · ONNX · 10 语种',
					title: '十语种本机语音，无需配云端 Key',
					desc: '语音识别与流式朗读全在本机 CPU 运行，支持开口打断与唤醒词，不用额外购买语音 API。'
				},
				preview: {
					leftLabel: 'webacp.dev',
					leftNote: '已配对主源',
					rightLabel: 'preview.webacp.dev',
					rightNote: '文档 · 应用 · 3D',
					title: '文档分屏阅读与独立沙箱预览',
					desc: '内置纯 Rust 解析 PDF 与 Office 文档边聊边看；Agent 生成的交互网页、数据小工具与 3D 模型运行在隔离源下，自动拦截 .env 与私钥。'
				},
				sessions: {
					rows: [
						{ name: 'auth-retry', state: 'live', detail: 'Claude Code · MacBook' },
						{ name: 'design-audit', state: 'parked', detail: 'Codex · 后台保活 2h' },
						{ name: 'api-bench', state: 'synced', detail: 'OpenCode · Mac mini' }
					],
					title: '多机并发，断线后台保活两小时',
					desc: '切网、锁屏或关掉标签页都不会中断任务；对话记录、文件与长期记忆全存在本地普通目录里。'
				},
				securityNote: '强制端到端加密 · 自动拦截 .env 与 SSH 私钥 · 设备管理权限严格锁源',
				securityLink: '安全模型',
				selfHostLink: '自建中继'
			},
			pricing: {
				heading: '核心全部开源，只为免折腾的官方中继付费。',
				lead: '不抽 Token 差价，不阉割任何本机功能，也不建中心化密码库。',
				free: {
					tag: '自建中继 · MIT 开源 · 永久免费',
					title: '部署到你自己的 Cloudflare 免费账号',
					desc: 'CLI、Web 工作台、通信协议与中继 Worker（Rust → WASM）100% MIT 开源。几分钟即可部署到你自己的 Cloudflare 账号，通过 6 位校验码或扫码直连，完全不依赖官方节点。',
					points: [
						'本机功能零阉割：多 Agent 并发、离线语音、文档分屏与本地应用沙箱全部开放',
						'无会员校验、无设备数限制，连路由元数据也只留在你自己的账号下'
					],
					cta: '查看自建中继指南 →'
				},
				hosted: {
					tag: '免费试用 7 天 · 之后 10 USDC / 月（按需手动续期）',
					title: '官方全球盲中继 & 多设备免配对直连',
					desc: '为什么不用邮箱密码？因为一旦有中心化账号库，中继服务器就能签发令牌冒充你操控电脑。官方中继通过 sub3 采用私钥签名（支持 Passkey 智能账户或自有钱包）绑定设备归属——你的电脑在本地独立验签，哪怕官方中继失陷也无法伪造一条指令。',
					points: [
						'免配域名与 Worker：手机与多台电脑同身份自动发现直连，支持后台任务推送与丢机一键远程吊销',
						'免费试用 7 天，不绑信用卡，到期自动停用不扣费；觉得省心再按月手动续期（10 USDC/月，用于维护公共节点），随时也可一行 --relay 切回自建，本地数据零锁定'
					],
					cta: '打开工作台免费试用 →'
				}
			},
			closing: {
				installTitle: '30 秒连上你的电脑。',
				unix: 'macOS / Linux',
				windows: 'Windows',
				copy: '复制',
				copied: '已复制',
				copyFail: '请手动复制',
				installNote: '独立 Rust 二进制 · 默认装入 ~/.local/bin · 自动校验 SHA-256 · 无需 sudo。',
				scriptLink: '查看安装脚本',
				releasesLink: '二进制与校验和',
				allCli: 'CLI 文档',
				quickCmds: [
					['webacp pair <配对码>', '配对网页'],
					['webacp link', '手机扫码'],
					['webacp service install', '后台自启']
				],
				devTitle: '刻意不封装 SDK。',
				devLead: '直接走标准 ACP JSON-RPC over WebSocket。访客自带本机 Agent 与订阅，你的网页应用无需跑后端，也不用替用户承担 Token 账单。',
				resources: [
					{ name: 'webacp.dev/llms.txt', desc: '供 AI Agent 读取的接入指南（含 /llms-full.txt 全量蓝图）' },
					{ name: 'examples/minimal/index.html', desc: '约 595 行单文件 HTML 完整客户端，无需打包构建' },
					{ name: 'docs/PROTOCOL.md', desc: '通信协议规范与加密测试向量' },
					{ name: 'clients/ts/', desc: '可直接拷走复用的浏览器客户端模块（密钥/配对/E2E）' },
					{ name: 'genui/', desc: '纯静态部署、由访客本地 Agent 驱动的生成式 UI 框架' }
				]
			},
			footer: {
				license: 'MIT 开源协议',
				demo: '工作台',
				pricing: '开源与定价',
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
			else if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh')) lang = 'zh';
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
					<a href="#pricing">{t.nav.pricing}</a>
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
					<p class="cta-note">{t.hero.ctaNote}</p>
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
					{#each AGENTS as agent (agent.id)}
						<li style="--brand: {agent.brand}">
							<svg
								class="agent-icon"
								viewBox={agent.viewBox}
								fill="currentColor"
								fill-rule={agent.fillRule}
								aria-hidden="true"
							>
								{#each agent.paths as p, i (i)}
									<path d={p.d} opacity={p.opacity} fill-rule={p.fillRule} />
								{/each}
								{#if agent.rects}
									{#each agent.rects as r, i (i)}
										<rect
											x={r.x}
											y={r.y}
											width={r.width}
											height={r.height}
											rx={r.rx}
											transform={r.transform}
										/>
									{/each}
								{/if}
							</svg>
							<span>{agent.name}</span>
						</li>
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

				<div class="why-strip" aria-label={t.relay.whyHeading}>
					<div class="why-label">{t.relay.whyHeading}</div>
					<div class="why-grid">
						{#each t.relay.whyItems as item (item.alt)}
							<div class="why-item">
								<strong>{item.alt}</strong>
								<p>{item.diff}</p>
							</div>
						{/each}
					</div>
				</div>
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

		<!-- Band 4: Honest Open Source vs Hosted Convenience -->
		<section class="band band-surface" id="pricing">
			<div class="shell">
				<h2>{t.pricing.heading}</h2>
				<p class="band-lead">{t.pricing.lead}</p>

				<div class="tiers-grid">
					<article class="tier-card">
						<span class="tier-tag">{t.pricing.free.tag}</span>
						<h3>{t.pricing.free.title}</h3>
						<p class="tier-desc">{t.pricing.free.desc}</p>
						<ul class="tier-points">
							{#each t.pricing.free.points as pt (pt)}
								<li>{pt}</li>
							{/each}
						</ul>
						<a class="tier-link" href={links.selfHost}>{t.pricing.free.cta}</a>
					</article>

					<article class="tier-card tier-hosted">
						<span class="tier-tag accent">{t.pricing.hosted.tag}</span>
						<h3>{t.pricing.hosted.title}</h3>
						<p class="tier-desc">{t.pricing.hosted.desc}</p>
						<ul class="tier-points">
							{#each t.pricing.hosted.points as pt (pt)}
								<li>{pt}</li>
							{/each}
						</ul>
						<a class="tier-link" href="/app">{t.pricing.hosted.cta}</a>
					</article>
				</div>
			</div>
		</section>

		<!-- Band 5: Dual Closing Split (Install + No SDK) -->
		<section class="band" id="start">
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
						<div class="install-links">
							<a href={`${GITHUB}/blob/main/scripts/${os === 'unix' ? 'install.sh' : 'install.ps1'}`}>{t.closing.scriptLink} →</a>
							<a href={`${GITHUB}/releases`}>{t.closing.releasesLink} →</a>
							<a href={links.usage}>{t.closing.allCli} →</a>
						</div>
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
				<a href="#pricing">{t.footer.pricing}</a>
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
		font-size: clamp(30px, 3.1vw, 42px);
		line-height: 1.08;
		letter-spacing: -0.038em;
		font-weight: 600;
		color: var(--ink);
	}

	.landing[lang='zh'] .hero-copy h1 {
		font-size: clamp(30px, 3.3vw, 46px);
		line-height: 1.16;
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

	.cta-note {
		margin: 12px 0 0;
		font-size: 13px;
		line-height: 1.5;
		color: var(--slate);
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
		align-items: center;
		justify-content: space-between;
		gap: 12px 20px;
		padding-top: 18px;
		border-top: 1px solid var(--rule);
	}

	.agents-label {
		font-family: var(--mono-face);
		font-size: 11.5px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--slate);
		flex-shrink: 0;
	}

	.agents-list {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 18px;
		list-style: none;
		margin: 0;
		padding: 0;
		font-size: 13px;
		font-weight: 500;
		color: var(--ink);
	}

	.agents-list li {
		display: inline-flex;
		align-items: center;
		gap: 6.5px;
		white-space: nowrap;
		transition: color 140ms ease;
	}

	.agent-icon {
		width: 15px;
		height: 15px;
		flex-shrink: 0;
		color: color-mix(in srgb, var(--ink) 72%, var(--slate));
		transition: color 150ms ease;
	}

	.agents-list li:hover .agent-icon {
		color: var(--brand, var(--ink));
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
		font-size: 12px;
		color: var(--slate);
		overflow-wrap: anywhere;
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

	.why-strip {
		margin-top: 28px;
		padding-top: 24px;
		border-top: 1px solid var(--rule);
	}

	.why-label {
		margin-bottom: 14px;
		font-family: var(--mono-face);
		font-size: 11.5px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--slate);
	}

	.why-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 20px 32px;
	}

	.why-item strong {
		display: block;
		margin-bottom: 5px;
		font-size: 14.5px;
		font-weight: 600;
		color: var(--ink);
	}

	.why-item p {
		margin: 0;
		font-size: 14px;
		line-height: 1.55;
		color: var(--slate);
		text-wrap: pretty;
	}

	/* Band 4: Open Source vs Hosted Convenience */
	.tiers-grid {
		margin-top: 28px;
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 20px;
	}

	.tier-card {
		border: 1px solid var(--rule-strong);
		border-radius: 4px;
		background: var(--paper);
		padding: 24px 26px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}

	.tier-hosted {
		border-color: color-mix(in srgb, var(--klein) 45%, var(--rule-strong));
	}

	.tier-tag {
		align-self: flex-start;
		font-family: var(--mono-face);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.06em;
		padding: 2px 8px;
		border-radius: 2px;
		background: var(--surface);
		color: var(--slate);
	}

	.tier-tag.accent {
		background: var(--klein-tint);
		color: var(--klein);
	}

	.tier-card h3 {
		margin: 2px 0 0;
		font-size: 18px;
		font-weight: 600;
		letter-spacing: -0.02em;
		color: var(--ink);
	}

	.tier-desc {
		margin: 0;
		font-size: 14.5px;
		line-height: 1.6;
		color: var(--slate);
		text-wrap: pretty;
	}

	.tier-points {
		margin: 4px 0 0;
		padding: 12px 0 0 18px;
		border-top: 1px solid var(--rule);
		display: flex;
		flex-direction: column;
		gap: 6px;
		font-size: 13.5px;
		line-height: 1.5;
		color: var(--ink);
	}

	.tier-link {
		margin-top: auto;
		padding-top: 8px;
		font-size: 14px;
		font-weight: 600;
		color: var(--klein);
	}

	.tier-link:hover {
		text-decoration: underline;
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

	.install-links {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 14px;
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
		.bento,
		.why-grid,
		.tiers-grid {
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
		.nav-links a:nth-child(n + 2) {
			display: none;
		}
	}
</style>
