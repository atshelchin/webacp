/** A path without the line number an agent may put after it (`src/a.rs:12`, `a.md#L3-L9`). */
export const withoutLine = (path: string) => path.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, '').replace(/(?<=[^\s:]):\d+(?::\d+)?$/, '');
