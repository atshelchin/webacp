// xterm.js and its stylesheet: a chunk of their own, loaded when a terminal opens
// (TerminalView.svelte), not with the console.
import '@xterm/xterm/css/xterm.css';
export { Terminal } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
