import { describe, expect, it } from "vitest";
import { fluidGrid } from "./fluidGrid";

describe("fluidGrid", () => {
    it("gives an upright phone four columns that fill the width", () => {
        const { columns, cell } = fluidGrid(328, 8);
        expect(columns).toBe(4);
        expect(cell * 4 + 8 * 3).toBeCloseTo(328);
    });

    it("never drops below four columns", () => {
        expect(fluidGrid(200, 8).columns).toBe(4);
    });

    it("keeps the column count even on wider screens", () => {
        expect(fluidGrid(768, 8).columns).toBe(8);
        expect(fluidGrid(600, 8).columns).toBe(6);
        expect(fluidGrid(500, 8).columns).toBe(4);
    });
});
