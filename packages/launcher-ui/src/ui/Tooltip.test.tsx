// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipHost } from "./Tooltip";

afterEach(cleanup);

describe("TooltipHost keyboard access", () => {
    it("shows on keyboard focus and hides on blur", () => {
        render(
            <>
                <TooltipHost />
                <button type="button" data-tip="Copy game id">Copy</button>
            </>,
        );
        const button = screen.getByRole("button", { name: "Copy" });

        act(() => button.focus());
        expect(screen.getByRole("tooltip").textContent).toBe("Copy game id");

        act(() => button.blur());
        expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("does not pop a tooltip when focus came from a pointer press", () => {
        render(
            <>
                <TooltipHost />
                <button type="button" data-tip="Copy game id">Copy</button>
            </>,
        );
        const button = screen.getByRole("button", { name: "Copy" });

        fireEvent.pointerDown(button);
        act(() => button.focus());
        expect(screen.queryByRole("tooltip")).toBeNull();
    });
});
