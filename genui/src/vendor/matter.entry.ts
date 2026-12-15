// matter-js for the widget sandbox: `await genui.lib('matter')`.
import Matter from 'matter-js';

const g = globalThis as any;
g.GenUILib = { ...g.GenUILib, matter: Matter };
