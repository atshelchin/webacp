// The agent's `figures` guide topic, loaded when ui_guide asks for it.
export const FIGURES_GUIDE = `FIGURES: which one
- chart: data you measured or counted (sales per quarter, shares of a whole, x/y samples). kind: bar (compare categories), line/area (change over an ordered axis), pie/donut (parts of one whole, ≤ 8 slices), scatter (two numeric variables).
- graph: mathematics: y = f(x), implicit curves f(x, y) = 0, points, segments, sliders for parameters. The person can pan, zoom and move the sliders; the curves follow without asking you.
- table: when exact values matter more than the shape, or there are more than ~4 series.

CHART {"type":"chart","id":"rev","kind":"bar","title":"Revenue","categories":["2022","2023","2024"],"series":[{"name":"EU","data":[12,18,25],"color":"c1"},{"name":"US","data":[9,14,22],"color":"c2"}],"stacked":false,"x":{"label":"Year"},"y":{"label":"Revenue","unit":"M$","min":0},"caption":"Fiscal years"}
- series[].data: one number (or null for a gap) per category; scatter (and numeric x lines): [[x,y],…]. pie/donut use the first series and categories as slice names.
- The simple form {"kind":"line","data":[{"label":"Mon","value":3},…]} still works for one series.
- In a \`\`\`chart block the kind may be written "type"; in a GenUI node "type" is always "chart" and the kind is "kind".
- Bind series to state ({"bind":"sales"}) to update the data with setState.

GRAPH {"type":"graph","id":"g1","functions":[{"fn":"a*x^2 + b","label":"y = ax² + b","color":"c1"},{"implicit":"x^2 + y^2 = 4","color":"c2"}],"points":[{"x":1,"y":"a + b","label":"P"}],"lines":[{"from":[-2,0],"to":[2,4],"dashed":true,"label":"secant"}],"params":[{"name":"a","min":-3,"max":3,"value":1},{"name":"b","min":-5,"max":5,"value":0}],"x":[-5,5],"y":[-5,10],"caption":"Drag the sliders"}
- Formulas: + - * / ^, implicit multiplication (2x, 3(x+1), x y), comparisons and c ? a : b; functions sin cos tan asin acos atan atan2 sinh cosh tanh exp ln log (natural; log(x, b)) log2 log10 sqrt cbrt abs floor ceil round sign min max pow mod hypot; constants pi, e, tau. -x^2 is -(x^2).
- fn is y in terms of x ("y =" may be written); implicit is an equation in x and y ("y^2 = x^3 - x + 1") or an expression that is zero on the curve.
- Point and segment coordinates may be formulas of the params so they move with the sliders.
- Frame the interesting part with x and y (default [-5,5] each).
- "equal": true for geometry (circles, angles, distances): one unit has the same length on both axes; x is kept and the y range follows the plot's shape around the centre of y.

COLORS: palette slots c1…c6 only (default: in order). Same meaning, same color across figures (e.g. P always c1, Q always c2). Points without a color are drawn in the text color, segments in a muted gray.

CALC: arithmetic in any value prop, computed in the browser (no round-trip):
{"calc":"price * qty * (1 + tax / 100)"} — names are top-level state keys; "with" binds names to any expression: {"calc":"p * n","with":{"p":{"bind":"form.price"},"n":{"bind":"form.qty"}}}.
Inputs coerce like a calculator: numeric strings → numbers, empty/null → 0; text → no result (null). Same functions as graphs.
Display: "digits": 0–10 fixed decimals, "style": "decimal"|"percent" (0.25 → 25%)|"compact" (1.2K), "unit": "kg" (suffix), "%" (attached) or an ISO currency like "USD"/"EUR". With any of these the result is text; without, a number.
Loan calculator (no dispatch needed):
{"version":1,"id":"loan","revision":1,"state":{"amount":250000,"rate":4.5,"years":25},"root":{"id":"root","type":"column","children":[
 {"id":"amount","type":"input","inputType":"number","label":"Loan amount","bind":"amount"},
 {"id":"rate","type":"slider","label":"Interest % per year","bind":"rate","min":0,"max":15,"step":0.1},
 {"id":"years","type":"slider","label":"Years","bind":"years","min":1,"max":40},
 {"id":"pay","type":"statistic","label":"Monthly payment","value":{"calc":"rate == 0 ? amount / (years*12) : amount * (rate/1200) / (1 - (1 + rate/1200)^(-years*12))","digits":2,"unit":"USD"}},
 {"id":"total","type":"statistic","label":"Total interest","value":{"calc":"(rate == 0 ? amount : amount * (rate/1200) * years*12 / (1 - (1 + rate/1200)^(-years*12))) - amount","digits":0,"unit":"USD"}}]}}`;
