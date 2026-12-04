/**
 * Decides which running game, if any, a Host API request came from. The answer depends only on the
 * sending webContents and the origin its frame is on right now; a gameId inside the request is never
 * consulted, so a game cannot ask for another game's saves by naming it.
 */
export interface GameSenderEntry {
    gameId: string;
}

export interface ResolveGameSenderInput<T extends GameSenderEntry> {
    running: ReadonlyMap<number, T>;
    isAlive: (entry: T) => boolean;
    originFor: (gameId: string) => string;
    senderId: number;
    frameUrl: string | null | undefined;
}

export function resolveGameSender<T extends GameSenderEntry>(input: ResolveGameSenderInput<T>): T | null {
    const entry = input.running.get(input.senderId);
    if (!entry || !input.isAlive(entry)) {
        return null;
    }
    if (!input.frameUrl) {
        return null;
    }
    let origin: string;
    try {
        origin = new URL(input.frameUrl).origin;
    } catch {
        return null;
    }
    return origin === input.originFor(entry.gameId) ? entry : null;
}
