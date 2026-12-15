// The QR scanner is GenUI's (../genui/src/scan/qr-detect.ts), which loads jsQR with import('jsqr').
// Vite takes this site's jsQR for it (vite.config.ts `dedupe`); this gives the type checker the same
// when genui/node_modules is not installed (TypeScript uses it only when 'jsqr' resolves nowhere else).
declare module 'jsqr' {
	export { default } from 'jsqr/dist/index';
	export * from 'jsqr/dist/index';
}
