// d3 for the widget sandbox: `await genui.lib('d3')`.
import * as d3 from 'd3';

const g = globalThis as any;
g.GenUILib = { ...g.GenUILib, d3 };
