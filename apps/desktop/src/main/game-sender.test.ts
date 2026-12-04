import { describe, expect, it } from "vitest";
import { gameHostname } from "./library";
import { resolveGameSender, type GameSenderEntry } from "./game-sender";

const PORT = 41234;
const originFor = (gameId: string) => `http://${gameHostname(gameId)}:${PORT}`;

type Entry = GameSenderEntry & { alive: boolean };

const mine: Entry = { gameId: "@mewbaka/game", alive: true };
const other: Entry = { gameId: "@other/game", alive: true };
const LAUNCHER_ID = 1;
const MINE_ID = 2;
const OTHER_ID = 3;

const running = new Map<number, Entry>([
    [MINE_ID, mine],
    [OTHER_ID, other],
]);

function resolve(senderId: number, frameUrl: string | null | undefined, map = running) {
    return resolveGameSender({
        running: map,
        isAlive: entry => entry.alive,
        originFor,
        senderId,
        frameUrl,
    });
}

describe("resolveGameSender", () => {
    it("returns the game whose window sent the request from its own origin", () => {
        expect(resolve(MINE_ID, `${originFor(mine.gameId)}/index.html`)).toBe(mine);
    });

    it("denies a sender that is not a game window", () => {
        expect(resolve(LAUNCHER_ID, `${originFor(mine.gameId)}/index.html`)).toBeNull();
    });

    it("denies a game window whose frame is on another game's origin", () => {
        expect(resolve(MINE_ID, `${originFor(other.gameId)}/index.html`)).toBeNull();
    });

    it("denies a frame on the right host but another port or scheme", () => {
        const host = gameHostname(mine.gameId);
        expect(resolve(MINE_ID, `http://${host}:${PORT + 1}/index.html`)).toBeNull();
        expect(resolve(MINE_ID, `https://${host}:${PORT}/index.html`)).toBeNull();
    });

    it("denies a frame that left for an outside page", () => {
        expect(resolve(MINE_ID, "https://example.com/")).toBeNull();
        expect(resolve(MINE_ID, "about:blank")).toBeNull();
    });

    it("denies a missing or unparsable frame url", () => {
        expect(resolve(MINE_ID, null)).toBeNull();
        expect(resolve(MINE_ID, undefined)).toBeNull();
        expect(resolve(MINE_ID, "not a url")).toBeNull();
    });

    it("denies a window that has already been destroyed", () => {
        const closed = new Map<number, Entry>([[MINE_ID, { ...mine, alive: false }]]);
        expect(resolve(MINE_ID, `${originFor(mine.gameId)}/index.html`, closed)).toBeNull();
    });
});
