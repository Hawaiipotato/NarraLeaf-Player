import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type {
    InstallReport,
    LauncherSettings,
    LauncherSnapshot,
    LibraryGame,
    LaunchMode,
} from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "./api";
import { t, tn } from "./i18n";
import { ContextMenu, type MenuEntry } from "./components/ContextMenu";
import { GameInfo } from "./components/GameInfo";
import { SaveManager } from "./components/SaveManager";
import { SettingsPanel } from "./components/SettingsPanel";
import { Tile } from "./components/Tile";
import { Toasts, type ToastItem } from "./components/Toasts";
import { formatRelative } from "./format";

type DialogState =
    | { kind: "saves"; gameId: string }
    | { kind: "info"; gameId: string }
    | { kind: "settings" }
    | null;

type MenuState = { gameId: string; x: number; y: number } | null;

export function App() {
    const api = getLauncher();
    const [snapshot, setSnapshot] = useState<LauncherSnapshot | null>(null);
    const [fatal, setFatal] = useState<string | null>(null);
    const [menu, setMenu] = useState<MenuState>(null);
    const [dialog, setDialog] = useState<DialogState>(null);
    const [toasts, setToasts] = useState<ToastItem[]>([]);
    const [installing, setInstalling] = useState(false);
    const [dragging, setDragging] = useState(false);
    const toastId = useRef(1);
    const dragDepth = useRef(0);

    const notify = useCallback((kind: ToastItem["kind"], message: string) => {
        const id = toastId.current++;
        setToasts(current => [...current.slice(-4), { id, kind, message }]);
        window.setTimeout(() => {
            setToasts(current => current.filter(item => item.id !== id));
        }, kind === "error" ? 7_000 : 4_500);
    }, []);

    const refresh = useCallback(async () => {
        try {
            const next = await api.getSnapshot();
            setSnapshot(next);
            setFatal(null);
        } catch {
            setFatal(t("launcher.errors.loadLibrary"));
        }
    }, [api]);

    useEffect(() => {
        void refresh();
        const offLibrary = api.onLibraryChanged(() => void refresh());
        const offGame = api.onGameStateChanged(state => {
            setSnapshot(current => {
                if (!current) {
                    return current;
                }
                const running = new Set(current.runningGameIds);
                if (state.running) {
                    running.add(state.gameId);
                } else {
                    running.delete(state.gameId);
                }
                return { ...current, runningGameIds: [...running] };
            });
        });
        const offToast = api.onToast(item => notify(item.kind, item.message));
        return () => {
            offLibrary();
            offGame();
            offToast();
        };
    }, [api, refresh, notify]);

    const launch = useCallback(async (game: LibraryGame, mode: LaunchMode): Promise<void> => {
        try {
            const result = await api.launchGame({
                gameId: game.gameId,
                mode,
                ...(mode === "continue" && game.latestSaveId ? { saveId: game.latestSaveId } : {}),
            });
            if (!result.ok) {
                notify("error", result.error.message);
            }
        } catch {
            notify("error", t("launcher.errors.launchFailed"));
        }
    }, [api, notify]);

    const reportInstall = useCallback((reports: InstallReport[]) => {
        const succeeded = reports.filter(report => report.ok);
        const failures = reports.filter(report => !report.ok && report.error.code !== "cancelled");
        if (succeeded.length === 1) {
            const only = succeeded[0];
            if (only?.ok) {
                const message = only.action === "updated"
                    ? t("launcher.install.updated", { title: only.title })
                    : only.action === "reinstalled"
                        ? t("launcher.install.reinstalled", { title: only.title })
                        : t("launcher.install.imported", { title: only.title });
                notify("success", message);
            }
        } else if (succeeded.length > 1) {
            notify("success", tn("launcher.install.importedMany", succeeded.length));
        }
        for (const failure of failures.slice(0, 2)) {
            if (!failure.ok) {
                notify("error", failure.error.message);
            }
        }
        void refresh();
    }, [notify, refresh]);

    const installFromDialog = useCallback(async () => {
        if (installing) {
            return;
        }
        setInstalling(true);
        try {
            reportInstall(await api.installFromDialog());
        } catch {
            notify("error", t("launcher.errors.installFailed"));
        } finally {
            setInstalling(false);
        }
    }, [api, installing, notify, reportInstall]);

    const installPaths = useCallback(async (paths: string[]) => {
        if (installing || paths.length === 0) {
            return;
        }
        setInstalling(true);
        try {
            reportInstall(await api.installPaths(paths));
        } catch {
            notify("error", t("launcher.errors.installFailed"));
        } finally {
            setInstalling(false);
        }
    }, [api, installing, notify, reportInstall]);

    useEffect(() => {
        const hasFiles = (event: DragEvent): boolean =>
            Array.from(event.dataTransfer?.types ?? []).includes("Files");
        const onDragEnter = (event: DragEvent): void => {
            if (!hasFiles(event)) {
                return;
            }
            event.preventDefault();
            dragDepth.current += 1;
            setDragging(true);
        };
        const onDragOver = (event: DragEvent): void => {
            if (!hasFiles(event)) {
                return;
            }
            event.preventDefault();
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = "copy";
            }
        };
        const onDragLeave = (event: DragEvent): void => {
            if (!hasFiles(event)) {
                return;
            }
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) {
                setDragging(false);
            }
        };
        const onDrop = (event: DragEvent): void => {
            if (!hasFiles(event)) {
                return;
            }
            event.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            const paths: string[] = [];
            for (const file of Array.from(event.dataTransfer?.files ?? [])) {
                try {
                    const filePath = api.pathForFile(file);
                    if (filePath.toLowerCase().endsWith(".nlgame")) {
                        paths.push(filePath);
                    }
                } catch {
                    // A dragged item without a filesystem path (a URL, a browser selection).
                }
            }
            if (paths.length === 0) {
                notify("info", t("launcher.drag.onlyPackages"));
                return;
            }
            void installPaths(paths);
        };
        window.addEventListener("dragenter", onDragEnter, true);
        window.addEventListener("dragover", onDragOver, true);
        window.addEventListener("dragleave", onDragLeave, true);
        window.addEventListener("drop", onDrop, true);
        return () => {
            window.removeEventListener("dragenter", onDragEnter, true);
            window.removeEventListener("dragover", onDragOver, true);
            window.removeEventListener("dragleave", onDragLeave, true);
            window.removeEventListener("drop", onDrop, true);
        };
    }, [api, installPaths, notify]);

    const enterMenu = (game: LibraryGame, event: MouseEvent<HTMLElement>): void => {
        setMenu({ gameId: game.gameId, x: event.clientX, y: event.clientY });
    };

    const updateSettings = async (patch: Partial<LauncherSettings>): Promise<void> => {
        const result = await api.setSettings(patch);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
    };

    const setGameLaunchMode = async (gameId: string, mode: "start" | "quickStart" | null): Promise<void> => {
        const result = await api.setGameLaunchMode(gameId, mode);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
    };

    const removeGame = async (game: LibraryGame): Promise<void> => {
        const result = await api.removeGame(game.gameId);
        if (!result.ok) {
            notify("error", result.error.message);
        } else if (result.value.removed) {
            notify("success", t("launcher.remove.removed", { title: game.title }));
        }
        await refresh();
    };

    const menuGame = menu ? snapshot?.games.find(game => game.gameId === menu.gameId) ?? null : null;
    const dialogGame = dialog && "gameId" in dialog
        ? snapshot?.games.find(game => game.gameId === dialog.gameId) ?? null
        : null;
    useEffect(() => {
        if (dialog && "gameId" in dialog && !dialogGame) {
            setDialog(null);
        }
    }, [dialog, dialogGame]);

    if (fatal && !snapshot) {
        return (
            <div className="splash">
                <div className="splash-card">
                    <h1>{t("common.appName")}</h1>
                    <p>{fatal}</p>
                    <button type="button" className="button primary" onClick={() => void refresh()}>
                        {t("common.retry")}
                    </button>
                </div>
            </div>
        );
    }

    if (!snapshot) {
        return (
            <div className="splash">
                <div className="splash-mark">N</div>
                <p>{t("common.loading")}</p>
            </div>
        );
    }

    const running = new Set(snapshot.runningGameIds);

    return (
        <div className="app">
            <header className="topbar">
                <div className="brand">
                    <div className="brand-mark" aria-hidden="true">N</div>
                    <div>
                        <h1>{t("common.appName")}</h1>
                        <p>
                            {snapshot.games.length === 0
                                ? t("launcher.subtitle.empty")
                                : (
                                    <>
                                        {tn("launcher.subtitle.games", snapshot.games.length)}
                                        {running.size > 0
                                            ? ` · ${tn("launcher.subtitle.running", running.size)}`
                                            : null}
                                    </>
                                )}
                        </p>
                    </div>
                </div>
                <div className="topbar-actions">
                    <button
                        type="button"
                        className="button primary"
                        onClick={() => void installFromDialog()}
                        disabled={installing}
                    >
                        <PlusIcon />
                        {installing ? t("launcher.importing") : t("launcher.importGame")}
                    </button>
                    <button
                        type="button"
                        className="icon-button"
                        onClick={() => setDialog({ kind: "settings" })}
                        aria-label={t("settings.title")}
                    >
                        <GearIcon />
                    </button>
                </div>
            </header>

            <main className="library">
                {snapshot.games.length === 0 ? (
                    <div className="empty-state">
                        <div className="empty-mark" aria-hidden="true"><PlusIcon size={28} /></div>
                        <h2>{t("launcher.empty.title")}</h2>
                        <p>{t("launcher.empty.description")}</p>
                        <button type="button" className="button primary" onClick={() => void installFromDialog()}>
                            {t("launcher.empty.action")}
                        </button>
                    </div>
                ) : (
                    <div className="tile-grid">
                        {snapshot.games.map(game => (
                            <Tile
                                key={game.gameId}
                                game={game}
                                running={running.has(game.gameId)}
                                onLaunch={() => void launch(game, game.effectiveLaunchMode)}
                                onMenu={event => enterMenu(game, event)}
                            />
                        ))}
                    </div>
                )}
            </main>

            {dragging ? (
                <div className="drop-overlay">
                    <div className="drop-card">
                        <PlusIcon size={26} />
                        <span>{t("launcher.drag.overlay")}</span>
                    </div>
                </div>
            ) : null}

            {menu && menuGame ? (
                <ContextMenu
                    x={menu.x}
                    y={menu.y}
                    onClose={() => setMenu(null)}
                    entries={buildMenuEntries(menuGame, snapshot, {
                        launch,
                        setGameLaunchMode,
                        removeGame,
                        openSaves: game => setDialog({ kind: "saves", gameId: game.gameId }),
                        openInfo: game => setDialog({ kind: "info", gameId: game.gameId }),
                    })}
                />
            ) : null}

            {dialog?.kind === "saves" && dialogGame ? (
                <SaveManager
                    game={dialogGame}
                    running={running.has(dialogGame.gameId)}
                    notify={notify}
                    onClose={() => setDialog(null)}
                    onChanged={() => void refresh()}
                />
            ) : null}

            {dialog?.kind === "info" && dialogGame ? (
                <GameInfo
                    game={dialogGame}
                    running={running.has(dialogGame.gameId)}
                    notify={notify}
                    onClose={() => setDialog(null)}
                />
            ) : null}

            {dialog?.kind === "settings" ? (
                <SettingsPanel
                    snapshot={snapshot}
                    onUpdate={updateSettings}
                    onClose={() => setDialog(null)}
                    notify={notify}
                />
            ) : null}

            <Toasts items={toasts} onDismiss={id => setToasts(current => current.filter(item => item.id !== id))} />
        </div>
    );
}

function buildMenuEntries(
    game: LibraryGame,
    snapshot: LauncherSnapshot,
    actions: {
        launch: (game: LibraryGame, mode: LaunchMode) => Promise<void>;
        setGameLaunchMode: (gameId: string, mode: "start" | "quickStart" | null) => Promise<void>;
        removeGame: (game: LibraryGame) => Promise<void>;
        openSaves: (game: LibraryGame) => void;
        openInfo: (game: LibraryGame) => void;
    },
): MenuEntry[] {
    const globalDefault = snapshot.settings.defaultLaunchMode === "start"
        ? t("launcher.menu.startMode")
        : t("launcher.menu.quickStartMode");
    return [
        {
            kind: "item",
            label: t("launcher.menu.start"),
            hint: game.effectiveLaunchMode === "start" ? t("launcher.menu.defaultHint") : undefined,
            onSelect: () => void actions.launch(game, "start"),
        },
        {
            kind: "item",
            label: t("launcher.menu.quickStart"),
            hint: game.effectiveLaunchMode === "quickStart" ? t("launcher.menu.defaultHint") : undefined,
            disabled: !game.capabilities.quickStart,
            onSelect: () => void actions.launch(game, "quickStart"),
        },
        {
            kind: "item",
            label: t("launcher.menu.continue"),
            disabled: !game.latestSaveId,
            hint: game.latestSaveAt ? formatRelative(game.latestSaveAt) : undefined,
            onSelect: () => void actions.launch(game, "continue"),
        },
        { kind: "separator" },
        { kind: "label", text: t("launcher.menu.defaultLaunchMode") },
        {
            kind: "item",
            label: t("launcher.menu.followGlobal", { mode: globalDefault }),
            checked: game.launchModeOverride === null,
            onSelect: () => void actions.setGameLaunchMode(game.gameId, null),
        },
        {
            kind: "item",
            label: t("launcher.menu.startMode"),
            checked: game.launchModeOverride === "start",
            onSelect: () => void actions.setGameLaunchMode(game.gameId, "start"),
        },
        {
            kind: "item",
            label: t("launcher.menu.quickStartMode"),
            checked: game.launchModeOverride === "quickStart",
            disabled: !game.capabilities.quickStart,
            onSelect: () => void actions.setGameLaunchMode(game.gameId, "quickStart"),
        },
        { kind: "separator" },
        { kind: "item", label: t("launcher.menu.saves"), onSelect: () => actions.openSaves(game) },
        { kind: "item", label: t("launcher.menu.info"), onSelect: () => actions.openInfo(game) },
        { kind: "separator" },
        { kind: "item", label: t("launcher.menu.remove"), onSelect: () => void actions.removeGame(game) },
    ];
}

function PlusIcon(props: { size?: number }) {
    return (
        <svg viewBox="0 0 16 16" width={props.size ?? 16} height={props.size ?? 16} aria-hidden="true">
            <path
                d="M8 2.5v11M2.5 8h11"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
            />
        </svg>
    );
}

function GearIcon() {
    return (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
                d="M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2Zm5.4 2.6c0 .4 0 .8-.1 1.2l1.3 1-1.3 2.2-1.5-.6c-.6.5-1.3.9-2 .9l-.3 1.6H5.4l-.3-1.6c-.8-.2-1.4-.5-2-.9l-1.5.6-1.3-2.2 1.3-1a7 7 0 0 1 0-2.4l-1.3-1 1.3-2.2 1.5.6c.6-.4 1.2-.7 2-.9L5.4 1.5h5.2l.3 1.6c.7.2 1.4.5 2 .9l1.5-.6 1.3 2.2-1.3 1c.1.4.1.8.1 1.4Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeLinejoin="round"
            />
        </svg>
    );
}
