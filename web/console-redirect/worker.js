// console.webacp.dev moved to webacp.dev/console.
export default {
	fetch(request) {
		const url = new URL(request.url);
		return Response.redirect(`https://webacp.dev/console${url.pathname === '/' ? '' : url.pathname}${url.search}`, 301);
	}
};
