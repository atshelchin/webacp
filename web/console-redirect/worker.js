// console.webacp.dev moved to webacp.dev/console.
export default {
	fetch(request) {
		const url = new URL(request.url);
		const suffix =
			url.pathname === '/' || url.pathname === '/console' || url.pathname === '/console/'
				? ''
				: url.pathname.startsWith('/console/')
					? url.pathname.slice('/console'.length)
					: url.pathname;
		return Response.redirect(`https://webacp.dev/console${suffix}${url.search}`, 301);
	}
};
