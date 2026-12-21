// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Copy } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { TouchLayoutContext } from "../layout/touch";
import { IconButton } from "./controls";
import { Toasts } from "./Toasts";

afterEach(cleanup);

describe("touch target sizing", () => {
    it("enlarges a touch IconButton to 48px without changing its icon size", () => {
        render(
            <TouchLayoutContext.Provider value>
                <IconButton size="sm" aria-label="Copy">
                    <Copy className="h-3.5 w-3.5" />
                </IconButton>
            </TouchLayoutContext.Provider>,
        );
        const button = screen.getByRole("button", { name: "Copy" });
        expect(button.className).toContain("h-12");
        expect(button.className).toContain("w-12");
        expect(button.querySelector("svg")?.getAttribute("class")).toContain("h-3.5");
        expect(button.querySelector("svg")?.getAttribute("class")).toContain("w-3.5");
    });

    it("keeps the desktop IconButton at 28px for the small size", () => {
        render(
            <IconButton size="sm" aria-label="Copy">
                <Copy className="h-3.5 w-3.5" />
            </IconButton>,
        );
        const button = screen.getByRole("button", { name: "Copy" });
        expect(button.className).toContain("h-7");
        expect(button.className).toContain("w-7");
        expect(button.className).not.toContain("h-12");
    });

    it("gives mobile snackbar close buttons a 48px hit area and still dismisses", () => {
        const onDismiss = vi.fn();
        render(
            <Toasts
                placement="bottom"
                items={[{ id: 7, kind: "info", message: "Saved" }]}
                onDismiss={onDismiss}
            />,
        );
        const close = screen.getByRole("button", { name: t("common.close") });
        expect(close.className).toContain("h-12");
        expect(close.className).toContain("w-12");
        expect(close.querySelector("svg")?.getAttribute("class")).toContain("h-3.5");
        fireEvent.click(close);
        expect(onDismiss).toHaveBeenCalledWith(7);
    });

    it("keeps desktop toast close buttons at 24px", () => {
        render(
            <Toasts
                placement="corner"
                items={[{ id: 8, kind: "info", message: "Saved" }]}
                onDismiss={vi.fn()}
            />,
        );
        const close = screen.getByRole("button", { name: t("common.close") });
        expect(close.className).toContain("h-6");
        expect(close.className).toContain("w-6");
        expect(close.className).not.toContain("h-12");
    });
});
