// Files the app imports with `{ type: 'file' }`: the bundler copies them as hashed same-origin
// assets and the import is their URL (fetched under CSP connect-src 'self').
declare module '*.bin' {
	const url: string;
	export default url;
}
