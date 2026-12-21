/**
 * An in-memory `LauncherApi` for working on the launcher page in a plain browser (`vite dev`).
 *
 * It is installed only by the dev entry, only when no host has provided `window.launcher`, so the
 * Electron window and the mobile shells never see it. URL parameters pick a scenario:
 * `?empty` for an empty library, `?platform=windows` for the non-macOS frame, `?platform=android`
 * for a host without file-manager actions, drag and drop or a movable save folder, `?static` to start with
 * live tiles off, `?saves-missing` for a chosen save folder whose drive is unplugged.
 */
import {
    DEFAULT_BOOTH_SETTINGS,
    normalizeLayout,
    type BoothSettings,
    type LauncherApi,
    type LauncherSettings,
    type LauncherSnapshot,
    type LibraryGame,
    type LibraryLayout,
    type SaveSlotSummary,
} from "@narraleaf/player-launcher-protocol";

function art(from: string, to: string, label: string): string {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">`
        + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>`
        + `<rect width="320" height="180" fill="url(#g)"/>`
        + `<circle cx="250" cy="40" r="22" fill="#fff" opacity=".7"/>`
        + `<path d="M0 150 Q80 110 160 140 T320 130 V180 H0Z" fill="#000" opacity=".35"/>`
        + `<text x="20" y="40" font-family="sans-serif" font-size="18" fill="#fff" opacity=".9">${label}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function icon(color: string): string {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="${color}"/>`
        + `<path d="M20 44c4-14 12-22 26-24-2 14-10 22-26 24z" fill="#fff" opacity=".9"/></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();

function game(partial: Partial<LibraryGame> & Pick<LibraryGame, "gameId" | "title" | "author">): LibraryGame {
    const slug = partial.gameId.slice(1).replace("/", "__");
    return {
        version: "1.0.0",
        hostApi: 1,
        accentColor: null,
        capabilities: { quickStart: true },
        installedAt: hoursAgo(200),
        installDir: `/Users/demo/Library/Application Support/NarraLeaf Player/games/${slug}`,
        saveFilePath: `/Users/demo/Library/Application Support/NarraLeaf Player/saves/${slug}.nlsave`,
        lastPlayedAt: null,
        launchCount: 0,
        launchModeOverride: null,
        effectiveLaunchMode: "start",
        saveCount: 0,
        latestSaveAt: null,
        latestSaveId: null,
        latestLine: null,
        latestSpeaker: null,
        signer: null,
        iconUrls: {},
        ...partial,
    };
}

export function installMockLauncher(): void {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get("platform");
    const platform = requested === "windows" || requested === "android" ? requested : "macos";
    const desktop = platform !== "android";
    let backEnabled = false;
    const backListeners = new Set<() => void>();
    let settings: LauncherSettings = { defaultLaunchMode: "start", theme: "system", liveTiles: !params.has("static") };
    let boothSettings: BoothSettings = {
        ...DEFAULT_BOOTH_SETTINGS,
        queue: ["@mewbaka/sable-hours", "@lantern/lantern-hours"],
        audio: { ...DEFAULT_BOOTH_SETTINGS.audio },
    };
    let boothPin: string | null = null;
    let games: LibraryGame[] = params.has("empty") ? [] : [
        game({
            gameId: "@mewbaka/sable-hours",
            title: "Sable Hours",
            author: "Mewbaka",
            version: "1.2.0",
            iconUrls: { wide: art("#2d4a7a", "#0b0d12", "Sable Hours"), tile: icon("#40a8c4") },
            lastPlayedAt: hoursAgo(2),
            launchCount: 14,
            saveCount: 6,
            latestSaveAt: hoursAgo(2),
            latestSaveId: "@autosave.0",
            latestSpeaker: "Iris",
            signer: { fingerprint: "B692 B234 BEE2 409D 105C 1BD0 E4F9 7B06" },
            latestLine: "So the clock tower has been stopped all this time. Then who has been ringing the bell every night?",
        }),
        game({
            gameId: "@lantern/lantern-hours",
            title: "灯笼时刻",
            author: "Lantern Team",
            accentColor: "#c46e9c",
            lastPlayedAt: hoursAgo(30),
            launchCount: 3,
            saveCount: 2,
            latestSaveAt: hoursAgo(30),
            latestSaveId: "slot-1",
            latestLine: "灯笼一盏接一盏地亮起来，河对岸却始终没有回应",
            effectiveLaunchMode: "quickStart",
        }),
        game({
            gameId: "@narraleaf/winter-tree",
            title: "冬之树 Winter Tree",
            author: "NarraLeaf",
            accentColor: "#7384ca",
            iconUrls: { tile: icon("#5d6aa3") },
            capabilities: { quickStart: false },
        }),
        game({
            gameId: "@sakura/sakura-school",
            title: "樱花学园 ～放课后的约定～",
            author: "Sakura Works",
            iconUrls: { wide: art("#c46e9c", "#3b1f33", "Sakura School") },
            lastPlayedAt: hoursAgo(120),
            launchCount: 1,
        }),
        game({
            gameId: "@narraleaf/fixture",
            title: "Fixture Game",
            author: "NarraLeaf",
            accentColor: "#40a8c4",
        }),
    ];
    const hints = () => games.map(item => ({ gameId: item.gameId, hasWideArt: item.iconUrls.wide !== undefined }));
    let layout: LibraryLayout = normalizeLayout({
        groups: [
            {
                id: "playing",
                name: "Playing",
                tiles: [
                    { gameId: "@mewbaka/sable-hours", size: "wide" },
                    { gameId: "@lantern/lantern-hours", size: "medium" },
                    { gameId: "@narraleaf/winter-tree", size: "small" },
                    { gameId: "@narraleaf/fixture", size: "small" },
                ],
            },
            { id: "later", name: "", tiles: [{ gameId: "@sakura/sakura-school", size: "large" }] },
        ],
    }, hints());
    const defaultSavesDir = "/Users/demo/Library/Application Support/NarraLeaf Player/saves";
    let savesDir = params.has("saves-missing") ? "/Volumes/Backup/NarraLeaf Saves" : defaultSavesDir;
    let running: string[] = params.has("empty") ? [] : ["@lantern/lantern-hours"];
    const listeners = { library: new Set<() => void>(), game: new Set<(state: never) => void>(), toast: new Set<(toast: never) => void>() };

    const slots: SaveSlotSummary[] = [
        { id: "@autosave.0", createdAt: hoursAgo(2), updatedAt: hoursAgo(2), playtimeSeconds: 4_380, reserved: true, autoSaveIndex: 0, speaker: "Iris", line: "So the clock tower has been stopped all this time. Then who has been ringing the bell every night?" },
        { id: "@autosave.1", createdAt: hoursAgo(5), updatedAt: hoursAgo(5), playtimeSeconds: 3_900, reserved: true, autoSaveIndex: 1, line: "The rain had not let up since the evening train left." },
        { id: "slot-1", createdAt: hoursAgo(26), updatedAt: hoursAgo(26), playtimeSeconds: 2_100, reserved: false, autoSaveIndex: null, speaker: "Noel", line: "Don't look back. Whatever you hear, keep walking." },
        { id: "slot-2", createdAt: hoursAgo(90), updatedAt: hoursAgo(90), playtimeSeconds: 40, reserved: false, autoSaveIndex: null },
    ];

    const snapshot = (): LauncherSnapshot => ({
        appVersion: "0.1.0",
        platform,
        dataDir: "/Users/demo/Library/Application Support/NarraLeaf Player",
        savesDir,
        saveLocation: {
            path: savesDir,
            defaultPath: defaultSavesDir,
            custom: savesDir !== defaultSavesDir,
            available: !params.has("saves-missing") || savesDir === defaultSavesDir,
            changeable: desktop,
        },
        gamesDir: "/Users/demo/Library/Application Support/NarraLeaf Player/games",
        portable: params.has("portable"),
        settings,
        booth: {
            settings: boothSettings,
            pinConfigured: boothPin !== null,
            active: false,
            gameId: null,
        },
        games: games.map(item => ({
            ...item,
            effectiveLaunchMode: item.launchModeOverride ?? (item.capabilities.quickStart ? item.effectiveLaunchMode : "start"),
        })),
        layout: normalizeLayout(layout, hints()),
        runningGameIds: running,
        ...(params.has("settings-recovered") ? {
            notices: [{ kind: "warning" as const, message: "A damaged settings file was preserved. The launcher settings were reset." }],
        } : {}),
        features: { revealInFileManager: desktop, dragAndDrop: desktop, boothMode: desktop, versionRollback: desktop },
    });
    const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value });
    const emitLibrary = (): void => listeners.library.forEach(listener => listener());

    const api: LauncherApi = {
        getSnapshot: () => Promise.resolve(snapshot()),
        installFromDialog: () => Promise.resolve([]),
        installPaths: () => Promise.resolve([]),
        removeGame: gameId => {
            games = games.filter(item => item.gameId !== gameId);
            running = running.filter(id => id !== gameId);
            emitLibrary();
            return ok({ removed: true, savesDeleted: false });
        },
        launchGame: request => {
            running = [...new Set([...running, request.gameId])];
            emitLibrary();
            return ok(null);
        },
        setGameLaunchMode: (gameId, mode) => {
            games = games.map(item => (item.gameId === gameId ? { ...item, launchModeOverride: mode } : item));
            return ok(null);
        },
        setSettings: patch => {
            settings = { ...settings, ...patch };
            return ok(settings);
        },
        setBoothSettings: patch => {
            boothSettings = {
                ...boothSettings,
                ...patch,
                audio: { ...boothSettings.audio, ...patch.audio },
            };
            return ok(boothSettings);
        },
        setBoothPin: pin => {
            boothPin = pin;
            return ok({ configured: pin !== null });
        },
        startBooth: gameId => {
            running = [...new Set([...running, gameId])];
            emitLibrary();
            return ok(null);
        },
        setLayout: next => {
            layout = normalizeLayout(next, hints());
            return ok(layout);
        },
        chooseSaveLocation: () => {
            savesDir = "/Users/demo/Dropbox/NarraLeaf Saves";
            emitLibrary();
            return ok({ path: savesDir, moved: 4, conflicts: 1 });
        },
        resetSaveLocation: () => {
            savesDir = defaultSavesDir;
            emitLibrary();
            return ok({ path: savesDir, moved: 4, conflicts: 0 });
        },
        revealSaveLocation: () => ok(null),
        listSaves: async () => ({ ok: true, value: slots, fileState: slots.length ? "slots" : "empty" }),
        listGameVersions: () => ok([
            { installId: "1.2.0-mock", version: "1.2.0", installedAt: hoursAgo(2), active: true, signer: null },
            { installId: "1.1.0-mock", version: "1.1.0", installedAt: hoursAgo(50), active: false, signer: null },
        ]),
        activateGameVersion: () => ok({ version: "1.1.0" }),
        readSavePreview: (_gameId, id) => ok(id === "slot-2" ? null : art("#1f3a4a", "#0b0d12", id)),
        deleteSave: () => ok({ deleted: true }),
        exportSave: () => ok(null),
        importSave: () => ok(null),
        revealSave: () => ok(null),
        revealGameFolder: () => ok(null),
        revealDataFolder: () => ok(null),
        openExternal: () => ok(null),
        pathForFile: () => "",
        onLibraryChanged: listener => {
            listeners.library.add(listener);
            return () => listeners.library.delete(listener);
        },
        onGameStateChanged: () => () => undefined,
        onToast: () => () => undefined,
        // Android's Back gesture, played by Alt+← (or `window.__nlBack()` from the console).
        ...(desktop ? {} : {
            setBackHandler: (enabled: boolean) => {
                backEnabled = enabled;
            },
            onBack: (listener: () => void) => {
                backListeners.add(listener);
                return () => backListeners.delete(listener);
            },
        }),
    };
    window.launcher = api;
    if (!desktop) {
        const back = (): void => {
            if (backEnabled) {
                backListeners.forEach(listener => listener());
            }
        };
        (window as unknown as { __nlBack: () => void }).__nlBack = back;
        window.addEventListener("keydown", event => {
            if (event.altKey && event.key === "ArrowLeft") {
                event.preventDefault();
                back();
            }
        });
    }
}
