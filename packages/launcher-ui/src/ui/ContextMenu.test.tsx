// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, type MenuEntry } from "./ContextMenu";

afterEach(cleanup);

function Harness(props: { entries: MenuEntry[] }) {
    const [open, setOpen] = useState(false);
    return (
        <div>
            <button type="button" onClick={() => setOpen(true)}>Open menu</button>
            {open ? <ContextMenu x={10} y={10} entries={props.entries} onClose={() => setOpen(false)} /> : null}
        </div>
    );
}

const entries: MenuEntry[] = [
    { kind: "item", label: "Start", onSelect: vi.fn() },
    { kind: "item", label: "Disabled", disabled: true, onSelect: vi.fn() },
    { kind: "item", label: "Continue", onSelect: vi.fn() },
    {
        kind: "submenu",
        label: "More",
        entries: [
            { kind: "item", label: "One", onSelect: vi.fn() },
            { kind: "item", label: "Two", onSelect: vi.fn() },
        ],
    },
];

function openMenu(): HTMLElement {
    render(<Harness entries={entries} />);
    const trigger = screen.getByRole("button", { name: "Open menu" });
    trigger.focus();
    fireEvent.click(trigger);
    return trigger;
}

describe("ContextMenu accessibility", () => {
    it("focuses the menu, exposes the current item to assistive tech, and supports Home/End", () => {
        openMenu();
        const menu = screen.getByRole("menu");
        expect(document.activeElement).toBe(menu);
        expect(menu.getAttribute("aria-activedescendant")).toBeNull();

        fireEvent.keyDown(window, { key: "ArrowDown" });
        const firstId = menu.getAttribute("aria-activedescendant");
        expect(firstId).toBeTruthy();
        expect(document.getElementById(firstId!)?.textContent).toContain("Start");

        fireEvent.keyDown(window, { key: "End" });
        const lastId = menu.getAttribute("aria-activedescendant");
        expect(document.getElementById(lastId!)?.textContent).toContain("More");

        fireEvent.keyDown(window, { key: "Home" });
        const homeId = menu.getAttribute("aria-activedescendant");
        expect(document.getElementById(homeId!)?.textContent).toContain("Start");

        fireEvent.keyDown(window, { key: "ArrowDown" });
        const nextId = menu.getAttribute("aria-activedescendant");
        expect(document.getElementById(nextId!)?.textContent).toContain("Continue");
    });

    it("closes on Tab and restores focus to the opener", () => {
        const trigger = openMenu();
        expect(screen.getByRole("menu")).toBeTruthy();

        fireEvent.keyDown(window, { key: "Tab" });
        expect(screen.queryByRole("menu")).toBeNull();
        expect(document.activeElement).toBe(trigger);
    });

    it("moves focus and aria-activedescendant into a keyboard-opened submenu", () => {
        const submenuEntries: MenuEntry[] = [
            { kind: "item", label: "Start", onSelect: vi.fn() },
            {
                kind: "submenu",
                label: "More",
                entries: [
                    { kind: "item", label: "One", onSelect: vi.fn() },
                    { kind: "item", label: "Two", onSelect: vi.fn() },
                ],
            },
        ];
        render(<Harness entries={submenuEntries} />);
        const trigger = screen.getByRole("button", { name: "Open menu" });
        trigger.focus();
        fireEvent.click(trigger);

        fireEvent.keyDown(window, { key: "ArrowDown" });
        fireEvent.keyDown(window, { key: "ArrowDown" });
        fireEvent.keyDown(window, { key: "ArrowRight" });

        const menus = screen.getAllByRole("menu");
        expect(menus).toHaveLength(2);
        const submenu = menus[1]!;
        expect(document.activeElement).toBe(submenu);
        const oneId = submenu.getAttribute("aria-activedescendant");
        expect(document.getElementById(oneId!)?.textContent).toContain("One");

        fireEvent.keyDown(window, { key: "ArrowDown" });
        const twoId = submenu.getAttribute("aria-activedescendant");
        expect(document.getElementById(twoId!)?.textContent).toContain("Two");

        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.getAllByRole("menu")).toHaveLength(1);
        const parent = screen.getByRole("menu");
        expect(document.activeElement).toBe(parent);
        const moreId = parent.getAttribute("aria-activedescendant");
        expect(document.getElementById(moreId!)?.textContent).toContain("More");
    });
});
