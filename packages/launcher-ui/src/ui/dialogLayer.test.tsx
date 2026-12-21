// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FullPage } from "../layout/MobileShell";
import { MenuSheet } from "./BottomSheet";
import { Modal } from "./Modal";
import type { MenuEntry } from "./ContextMenu";

const entries: MenuEntry[] = [
    { kind: "item", label: "Light", checked: true, onSelect: vi.fn() },
    { kind: "item", label: "Dark", checked: false, onSelect: vi.fn() },
];

function Harness() {
    const [pageOpen, setPageOpen] = useState(false);
    const [sheetOpen, setSheetOpen] = useState(false);
    return (
        <div>
            <button type="button" onClick={() => setPageOpen(true)}>Open settings</button>
            {pageOpen ? (
                <FullPage title="Settings" onClose={() => setPageOpen(false)}>
                    <button type="button" onClick={() => setSheetOpen(true)}>Choose theme</button>
                    <button type="button">Other setting</button>
                    {sheetOpen ? (
                        <MenuSheet label="Theme" entries={entries} onClose={() => setSheetOpen(false)} />
                    ) : null}
                </FullPage>
            ) : null}
        </div>
    );
}

function DesktopModalHarness() {
    const [open, setOpen] = useState(false);
    return (
        <div>
            <button type="button" onClick={() => setOpen(true)}>Open details</button>
            {open ? (
                <Modal title="Details" onClose={() => setOpen(false)}>
                    <button type="button">Inside modal</button>
                </Modal>
            ) : null}
        </div>
    );
}

let rectSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    rectSpy = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
        () => ({ length: 1 } as unknown as DOMRectList),
    );
    Object.defineProperty(window, "launcher", {
        value: { setBackHandler: vi.fn() },
        configurable: true,
    });
});

afterEach(() => {
    cleanup();
    rectSpy.mockRestore();
    delete (window as { launcher?: unknown }).launcher;
});

function dialog(label: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
    if (!element) {
        throw new Error(`Missing dialog: ${label}`);
    }
    return element;
}

describe("dialog layer stack", () => {
    it("makes the background inert, loops Tab inside FullPage, and restores focus on close", () => {
        render(<Harness />);
        const background = document.querySelector<HTMLElement>("#root") ?? document.body.firstElementChild as HTMLElement;
        const open = screen.getByRole("button", { name: "Open settings" });
        open.focus();
        fireEvent.click(open);

        const page = dialog("Settings");
        const first = page.querySelector<HTMLButtonElement>("button")!;
        const last = Array.from(page.querySelectorAll<HTMLButtonElement>("button")).at(-1)!;
        expect(document.activeElement).toBe(page);
        expect(background.hasAttribute("inert")).toBe(true);
        expect(page.hasAttribute("inert")).toBe(false);

        fireEvent.keyDown(window, { key: "Tab" });
        expect(document.activeElement).toBe(first);
        last.focus();
        fireEvent.keyDown(window, { key: "Tab" });
        expect(document.activeElement).toBe(first);
        first.focus();
        fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(last);

        fireEvent.keyDown(window, { key: "Escape" });
        expect(document.querySelector('[role="dialog"][aria-label="Settings"]')).toBeNull();
        expect(background.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(open);
    });

    it("keeps a MenuSheet as the only top layer and closes only it on Escape", () => {
        render(<Harness />);
        const background = document.body.firstElementChild as HTMLElement;
        const open = screen.getByRole("button", { name: "Open settings" });
        open.focus();
        fireEvent.click(open);

        const page = dialog("Settings");
        const chooseTheme = screen.getByRole("button", { name: "Choose theme" });
        chooseTheme.focus();
        fireEvent.click(chooseTheme);

        const sheet = dialog("Theme");
        const light = screen.getByRole("menuitemradio", { name: "Light" });
        const dark = screen.getByRole("menuitemradio", { name: "Dark" });
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
        expect(background.hasAttribute("inert")).toBe(true);
        expect(page.hasAttribute("inert")).toBe(true);
        expect(sheet.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(sheet);

        fireEvent.keyDown(window, { key: "Tab" });
        expect(document.activeElement).toBe(light);
        dark.focus();
        fireEvent.keyDown(window, { key: "Tab" });
        expect(document.activeElement).toBe(light);
        light.focus();
        fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
        expect(document.activeElement).toBe(dark);

        fireEvent.keyDown(window, { key: "Escape" });
        expect(document.querySelector('[role="dialog"][aria-label="Theme"]')).toBeNull();
        expect(dialog("Settings").hasAttribute("inert")).toBe(false);
        expect(background.hasAttribute("inert")).toBe(true);
        expect(document.activeElement).toBe(chooseTheme);

        fireEvent.keyDown(window, { key: "Escape" });
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(background.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(open);
    });

    it("uses the same single Escape path for desktop Modal", () => {
        render(<DesktopModalHarness />);
        const background = document.body.firstElementChild as HTMLElement;
        const open = screen.getByRole("button", { name: "Open details" });
        open.focus();
        fireEvent.click(open);

        const modal = dialog("Details");
        expect(document.activeElement).toBe(modal);
        expect(background.hasAttribute("inert")).toBe(true);

        fireEvent.keyDown(window, { key: "Escape" });
        expect(document.querySelector('[role="dialog"][aria-label="Details"]')).toBeNull();
        expect(background.hasAttribute("inert")).toBe(false);
        expect(document.activeElement).toBe(open);
    });
});
