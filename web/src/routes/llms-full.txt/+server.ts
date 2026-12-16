import protocolEn from '../../../../docs/PROTOCOL.en.md?raw';
import minimalHtml from '../../../../examples/minimal/index.html?raw';
import usageMd from '../../../../docs/USAGE.md?raw';
import selfHostingMd from '../../../../docs/SELF-HOSTING.md?raw';
import type { RequestHandler } from './$types';

export const prerender = true;

const HEADER = `# webacp — Full AI Agent Integration Blueprint

> Complete self-contained reference for building web apps on top of webacp. Generated directly from the repository's authoritative specification, zero-dependency reference client, CLI usage guide, and relay self-hosting docs.
>
> Summary index: https://webacp.dev/llms.txt
> Repository: https://github.com/atshelchin/webacp

## Contents
1. Wire Protocol Specification (docs/PROTOCOL.en.md)
2. Zero-Dependency Reference Client (examples/minimal/index.html)
3. CLI Usage & Device Configuration (docs/USAGE.md)
4. Self-Hosting the Relay (docs/SELF-HOSTING.md)

================================================================================
SECTION 1: WIRE PROTOCOL SPECIFICATION (docs/PROTOCOL.en.md)
================================================================================

`;

const BODY = `${HEADER}${protocolEn.trim()}

================================================================================
SECTION 2: ZERO-DEPENDENCY REFERENCE CLIENT (examples/minimal/index.html)
================================================================================

\`\`\`html
${minimalHtml.trim()}
\`\`\`

================================================================================
SECTION 3: CLI USAGE & DEVICE CONFIGURATION (docs/USAGE.md)
================================================================================

${usageMd.trim()}

================================================================================
SECTION 4: SELF-HOSTING THE RELAY (docs/SELF-HOSTING.md)
================================================================================

${selfHostingMd.trim()}
`;

export const GET: RequestHandler = () =>
	new Response(BODY, {
		headers: {
			'content-type': 'text/plain; charset=utf-8'
		}
	});
