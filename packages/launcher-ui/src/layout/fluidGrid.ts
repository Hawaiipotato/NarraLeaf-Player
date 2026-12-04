/** The cell edge the phone grid aims for; the real edge stretches so the columns fill the width. */
const TARGET_CELL = 88;

/**
 * The phone layout's start grid: an even number of columns, at least four, sized to fill `width`.
 * Four columns on an upright phone make a medium tile half the width and a wide or large tile the
 * full width, the proportions of a phone start screen; a tablet or a turned phone gets more.
 */
export function fluidGrid(width: number, gap: number): { columns: number; cell: number } {
    let columns = Math.max(4, Math.floor((width + gap) / (TARGET_CELL + gap)));
    if (columns % 2 === 1) {
        columns -= 1;
    }
    const cell = Math.max(1, (width - gap * (columns - 1)) / columns);
    return { columns, cell };
}
