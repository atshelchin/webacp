// markdown-it in a chunk of its own: index.html preloads it next to the entry
// (build.ts adds the <link rel="modulepreload">), so it is normally there before the
// first agent message is drawn; until then rich text shows as plain paragraphs (rich.ts).
export { default } from 'markdown-it';
