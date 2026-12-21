import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
    Archive,
    Download,
    FastForward,
    FolderInput,
    Grid2x2,
    History,
    Info,
    Loader2,
    MousePointerClick,
    Play,
    Plus,
    Presentation,
    Trash2,
    XCircle,
} from "lucide-react";
import {
    locateTile,
    moveTile,
    resizeTile,
    TILE_SIZES,
    type BoothSettings,
    type InstallReport,
    type LauncherSettings,
    type LauncherSnapshot,
    type LibraryGame,
    type LibraryLayout,
    type LaunchMode,
    type SaveListResult,
    type TileSize,
} from "@narraleaf/player-launcher-protocol";
import { canContinue, continueDetail, continueRequest, importMode, listContinueRestriction, needsReview, removalNotice, reviewLabel, saveError, type SaveNotice } from "./saveStatus";
import { getLauncher } from "./api";
import { t, tn } from "./i18n";
import { GameInfo } from "./components/GameInfo";
import { GameSheet } from "./components/GameSheet";
import { SaveManager } from "./components/SaveManager";
import { formatRelative } from "./format";
import { AppShell, PRODUCT_MARK_SRC, Sidebar, type LauncherPage } from "./layout/AppShell";
import { FullPage } from "./layout/MobileShell";
import { isTouchPlatform, TouchLayoutContext } from "./layout/touch";
import { LibraryPage } from "./pages/LibraryPage";
import { BoothPage } from "./pages/BoothPage";
import { SettingsPage } from "./pages/SettingsPage";
import { ContextMenu, type MenuEntry } from "./ui/ContextMenu";
import { Button } from "./ui/controls";
import { Toasts, type ToastItem } from "./ui/Toasts";
import { TooltipHost } from "./ui/Tooltip";

type DialogState =
    | { kind: "saves"; gameId: string; failure?: { key: string; notice: SaveNotice } }
    | { kind: "info"; gameId: string }
    | null;

const RECENT_LIMIT = 5;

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
    const [page, setPage] = useState<LauncherPage>("library");
    const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
    const toastId = useRef(1);
    const dragDepth = useRef(0);

    const notify = useCallback((kind: ToastItem["kind"], message: string, inspectSaves?: () => void) => {
        const id = toastId.current++;
        setToasts(current => [...current, { id, kind, message, ...(inspectSaves && { inspectSaves }) }]);
    }, []);

    const dismissToast = useCallback((id: number) => {
        setToasts(current => current.filter(item => item.id !== id));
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

    const noticeKeys = useRef(new Set<string>());
    useEffect(() => {
        for (const notice of snapshot?.notices ?? []) {
            const key = `${notice.kind}:${notice.message}`;
            if (noticeKeys.current.has(key)) {
                continue;
            }
            noticeKeys.current.add(key);
            notify(notice.kind === "warning" ? "info" : notice.kind, notice.message);
        }
    }, [snapshot?.notices, notify]);

    const keyFor = useCallback((game: LibraryGame) => JSON.stringify([game.gameId, game.installedAt, snapshot?.saveLocation.path]),
        [snapshot?.saveLocation.path]);
    const [observations, setObservations] = useState(() => new Map<string, {
        time: string | undefined;
        restriction: string | undefined;
    }>());
    const launch = useCallback(async (game: LibraryGame, mode: LaunchMode, saveId?: string): Promise<void> => {
        const request = mode === "continue"
            ? continueRequest(game, observations.get(keyFor(game))?.restriction, saveId)
            : { gameId: game.gameId, mode };
        if (!request) return;
        try {
            const result = await api.launchGame(request);
            if (!result.ok) {
                const notice = saveError(result.error);
                const inspect = result.error.reason || result.error.recovery || result.error.code === "io_error" || result.error.code === "conflict"
                    || (api.listSaveRecovery && (result.error.code === "denied" || result.error.code === "unsupported"));
                notify("error", [notice.message, ...notice.details].join("\n"), inspect ? () => {
                    setDialog({ kind: "saves", gameId: game.gameId, failure: { key: keyFor(game), notice } });
                } : undefined);
            }
        } catch {
            notify("error", t("launcher.errors.launchFailed"));
        }
    }, [api, notify, keyFor, observations]);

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

    const dragAndDrop = snapshot?.features.dragAndDrop ?? false;
    useEffect(() => {
        if (!dragAndDrop) {
            return;
        }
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
    }, [api, dragAndDrop, installPaths, notify]);

    const enterMenu = (game: LibraryGame, event: MouseEvent<HTMLElement>, anchored = false): void => {
        if (anchored) {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu({ gameId: game.gameId, x: rect.left, y: rect.bottom + 4 });
            return;
        }
        setMenu({ gameId: game.gameId, x: event.clientX, y: event.clientY });
    };

    const updateSettings = async (patch: Partial<LauncherSettings>): Promise<void> => {
        const result = await api.setSettings(patch);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
    };

    const updateBoothSettings = async (patch: Partial<BoothSettings>): Promise<void> => {
        const result = await api.setBoothSettings(patch);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
    };

    const setBoothPin = async (pin: string | null): Promise<boolean> => {
        const result = await api.setBoothPin(pin);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
        return result.ok;
    };

    const startBooth = async (game: LibraryGame): Promise<void> => {
        if (snapshot?.booth && !snapshot.booth.pinConfigured) {
            notify("info", t("settings.booth.pinRequiredHint"));
            setPage("booth");
            return;
        }
        try {
            const result = await api.startBooth(game.gameId);
            if (!result.ok) {
                const notice = saveError(result.error);
                notify("error", [notice.message, ...notice.details].join("\n"));
            }
        } catch {
            notify("error", t("launcher.errors.launchFailed"));
        }
    };

    const setGameLaunchMode = async (gameId: string, mode: "start" | "quickStart" | null): Promise<void> => {
        const result = await api.setGameLaunchMode(gameId, mode);
        if (!result.ok) {
            notify("error", result.error.message);
        }
        await refresh();
    };

    /**
     * Shows the new arrangement at once and stores it in the background. The host answers with the
     * normalized layout, which replaces the optimistic one; a failure reloads what the host has.
     */
    const applyLayout = useCallback(async (layout: LibraryLayout): Promise<void> => {
        setSnapshot(current => (current ? { ...current, layout } : current));
        try {
            const result = await api.setLayout(layout);
            if (result.ok) {
                setSnapshot(current => (current ? { ...current, layout: result.value } : current));
                return;
            }
            notify("error", result.error.message);
        } catch {
            notify("error", t("errors.requestFailed"));
        }
        await refresh();
    }, [api, notify, refresh]);

    const removeGame = async (game: LibraryGame): Promise<void> => {
        try {
            const notice = removalNotice(await api.removeGame(game.gameId), game.title);
            if (notice) notify(notice.kind, [notice.message, ...notice.details].join("\n"));
        } catch {
            notify("error", t("saves.outcomeUnknown"));
        }
        await refresh();
    };

    const menuGame = menu ? snapshot?.games.find(game => game.gameId === menu.gameId) ?? null : null;
    const dialogGame = dialog ? snapshot?.games.find(game => game.gameId === dialog.gameId) ?? null : null;
    const inspectionKey = dialogGame && keyFor(dialogGame);
    const recordReview = useCallback((review: boolean, listing: SaveListResult | null) => {
        if (!inspectionKey) return;
        const time = new Date().toLocaleString();
        setObservations(previous => {
            const restriction = listContinueRestriction(listing, previous.get(inspectionKey)?.restriction);
            if (!review && restriction === undefined && !previous.has(inspectionKey)) return previous;
            const next = new Map(previous);
            if (review || restriction !== undefined) next.set(inspectionKey, { time: review ? time : undefined, restriction });
            else next.delete(inspectionKey);
            return next;
        });
    }, [inspectionKey]);
    const reviewHint = (game: LibraryGame) => {
        if (game.saveStatus && needsReview(game.saveStatus)) return reviewLabel(game.saveStatus);
        const time = observations.get(keyFor(game))?.time;
        return time && t("saves.reviewAt", { time });
    };

    useEffect(() => {
        if (dialog && !dialogGame) {
            setDialog(null);
        }
    }, [dialog, dialogGame]);

    const recent = useMemo(
        () => (snapshot?.games ?? [])
            .filter(game => game.lastPlayedAt !== null)
            .sort((a, b) => (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? ""))
            .slice(0, RECENT_LIMIT),
        [snapshot?.games],
    );

    if (fatal && !snapshot) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-4 bg-surface p-6 text-center">
                <img src={PRODUCT_MARK_SRC} className="h-10 w-10" alt="" aria-hidden draggable={false} />
                <div>
                    <h1 className="m-0 text-base font-semibold text-fg">{t("common.appName")}</h1>
                    <p role="alert" className="nl-selectable-text m-0 mt-1 text-sm text-fg-muted">{fatal}</p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button variant="secondary" size="lg" onClick={returnFromLoadError}>{t("common.back")}</Button>
                    <Button variant="primary" size="lg" onClick={() => void refresh()}>{t("common.retry")}</Button>
                </div>
            </div>
        );
    }

    if (!snapshot) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-3 bg-surface text-sm text-fg-muted">
                <img src={PRODUCT_MARK_SRC} className="h-10 w-10" alt="" aria-hidden draggable={false} />
                <span className="flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("common.loading")}
                </span>
            </div>
        );
    }

    const running = new Set(snapshot.runningGameIds);
    const launchLabel = (game: LibraryGame): string =>
        game.effectiveLaunchMode === "quickStart" ? t("launcher.menu.quickStart") : t("launcher.menu.start");

    const touch = isTouchPlatform(snapshot.platform);
    const settingsPage = (
        <SettingsPage
            snapshot={snapshot}
            onUpdate={updateSettings}
            notify={notify}
            onChanged={() => void refresh()}
        />
    );
    const boothPage = snapshot.features.boothMode === true && snapshot.booth ? (
        <BoothPage
            snapshot={snapshot}
            booth={snapshot.booth}
            onUpdate={updateBoothSettings}
            onPin={setBoothPin}
            notify={notify}
        />
    ) : null;
    const libraryPage = (
        <LibraryPage
            games={snapshot.games}
            layout={snapshot.layout}
            running={running}
            installing={installing}
            dragAndDrop={snapshot.features.dragAndDrop}
            liveTiles={snapshot.settings.liveTiles}
            launchLabel={launchLabel}
            reviewHint={reviewHint}
            renamingGroupId={renamingGroupId}
            onRenamingGroupChange={setRenamingGroupId}
            onImport={() => void installFromDialog()}
            {...(touch ? { onOpenSettings: () => setPage("settings") } : {})}
            onLaunch={game => void launch(game, game.effectiveLaunchMode)}
            onMenu={enterMenu}
            onLayoutChange={layout => void applyLayout(layout)}
        />
    );
    const menuEntries = menuGame ? buildMenuEntries(menuGame, snapshot, {
        review: reviewHint(menuGame),
        restriction: observations.get(keyFor(menuGame))?.restriction,
        launch,
        setGameLaunchMode,
        removeGame,
        startBooth: game => void startBooth(game),
        openSaves: game => setDialog({ kind: "saves", gameId: game.gameId }),
        openInfo: game => setDialog({ kind: "info", gameId: game.gameId }),
        resize: (game, size) => void applyLayout(resizeTile(snapshot.layout, game.gameId, size)),
        moveToGroup: (game, groupId) => {
            const group = snapshot.layout.groups.find(entry => entry.id === groupId);
            if (group) {
                void applyLayout(moveTile(snapshot.layout, game.gameId, {
                    kind: "group",
                    groupId,
                    index: group.tiles.length,
                }));
            }
        },
        moveToNewGroup: game => {
            const groupId = `g-${Date.now().toString(36)}`;
            setPage("library");
            setRenamingGroupId(groupId);
            void applyLayout(moveTile(snapshot.layout, game.gameId, {
                kind: "newGroup",
                groupIndex: snapshot.layout.groups.length,
                groupId,
            }));
        },
    }) : null;
    // Snackbars sit over the import button while the library shows it.
    const toastPlacement = !touch
        ? "corner"
        : page === "library" && dialog === null && snapshot.games.length > 0 ? "aboveFab" : "bottom";

    const content = (pageContent: ReactNode): ReactNode => (
        <div className="flex h-full min-h-0 flex-col">
            {fatal ? <RefreshErrorBanner message={fatal} touch={touch} onRetry={() => void refresh()} /> : null}
            <div className="min-h-0 flex-1 overflow-hidden">{pageContent}</div>
        </div>
    );

    return (
        <TouchLayoutContext.Provider value={touch}>
            {touch ? null : <TooltipHost />}
            {touch ? (
                <div className="fixed inset-0 overflow-hidden bg-surface pt-[var(--nl-inset-top)] text-fg">{content(libraryPage)}</div>
            ) : (
            <AppShell
                platform={snapshot.platform}
                sidebar={
                    <Sidebar
                        appVersion={snapshot.appVersion}
                        page={page}
                        onPage={setPage}
                        gameCount={snapshot.games.length}
                        boothEnabled={snapshot.features.boothMode === true && snapshot.booth !== undefined}
                        recent={recent}
                        running={running}
                        onLaunch={game => void launch(game, game.effectiveLaunchMode)}
                        onMenu={(game, event) => enterMenu(game, event)}
                        launchHint={launchLabel}
                    />
                }
            >
                {content(page === "booth" ? (boothPage ?? libraryPage) : page === "settings" ? settingsPage : libraryPage)}
            </AppShell>
            )}

            {touch && page === "settings" ? (
                <FullPage title={t("settings.title")} onClose={() => setPage("library")}>
                    {settingsPage}
                </FullPage>
            ) : null}

            {dragging ? (
                <div className="pointer-events-none fixed inset-0 z-[70] flex animate-fade-in items-center justify-center bg-black/60 backdrop-blur-sm">
                    <div className="flex flex-col items-center gap-3 rounded-lg border-2 border-dashed border-primary bg-surface-overlay px-10 py-8 text-fg shadow-2xl">
                        <Download className="h-7 w-7 text-primary" />
                        <span className="text-sm">{t("launcher.drag.overlay")}</span>
                    </div>
                </div>
            ) : null}

            {menu && menuGame && menuEntries ? (
                touch ? (
                    <GameSheet
                        game={menuGame}
                        running={running.has(menuGame.gameId)}
                        launch={menuEntries.launch}
                        entries={menuEntries.manage}
                        onClose={() => setMenu(null)}
                    />
                ) : (
                    <ContextMenu
                        x={menu.x}
                        y={menu.y}
                        onClose={() => setMenu(null)}
                        entries={[...menuEntries.launch, { kind: "separator" }, ...menuEntries.manage]}
                    />
                )
            ) : null}

            {dialog?.kind === "saves" && dialogGame ? (
                <SaveManager
                    key={inspectionKey}
                    mode={importMode(snapshot)}
                    onReview={recordReview}
                    onContinue={id => launch(dialogGame, "continue", id)}
                    launchFailure={dialog.failure && dialog.failure.key === inspectionKey ? dialog.failure.notice : undefined}
                    game={dialogGame}
                    running={running.has(dialogGame.gameId)}
                    canReveal={snapshot.features.revealInFileManager}
                    notify={notify}
                    onClose={() => setDialog(null)}
                    onChanged={() => void refresh()}
                />
            ) : null}

            {dialog?.kind === "info" && dialogGame ? (
                <GameInfo
                    game={dialogGame}
                    running={running.has(dialogGame.gameId)}
                    canReveal={snapshot.features.revealInFileManager}
                    notify={notify}
                    onClose={() => setDialog(null)}
                    onChanged={() => void refresh()}
                />
            ) : null}

            <Toasts
                items={toasts}
                placement={toastPlacement}
                onDismiss={dismissToast}
            />
        </TouchLayoutContext.Provider>
    );
}

function RefreshErrorBanner(props: { message: string; touch: boolean; onRetry: () => void }) {
    return (
        <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center gap-2 border-b border-danger/30 bg-danger/10 px-4 py-2 text-sm text-danger"
        >
            <XCircle className="h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 break-words">{props.message}</span>
            <Button
                variant="secondary"
                size={props.touch ? "lg" : "sm"}
                className={props.touch ? "min-h-12 shrink-0" : "shrink-0"}
                onClick={props.onRetry}
            >
                {t("common.retry")}
            </Button>
        </div>
    );
}

/** Leave the startup failure page: go back when there is history, otherwise close the launcher window. */
function returnFromLoadError(): void {
    if (window.history.length > 1) {
        window.history.back();
    } else {
        window.close();
    }
}

function buildMenuEntries(
    game: LibraryGame,
    snapshot: LauncherSnapshot,
    actions: {
        review: string | undefined;
        restriction: string | undefined;
        launch: (game: LibraryGame, mode: LaunchMode) => Promise<void>;
        setGameLaunchMode: (gameId: string, mode: "start" | "quickStart" | null) => Promise<void>;
        removeGame: (game: LibraryGame) => Promise<void>;
        startBooth: (game: LibraryGame) => void;
        openSaves: (game: LibraryGame) => void;
        openInfo: (game: LibraryGame) => void;
        resize: (game: LibraryGame, size: TileSize) => void;
        moveToGroup: (game: LibraryGame, groupId: string) => void;
        moveToNewGroup: (game: LibraryGame) => void;
    },
): { launch: MenuEntry[]; manage: MenuEntry[] } {
    const globalDefault = snapshot.settings.defaultLaunchMode === "start"
        ? t("launcher.menu.startMode")
        : t("launcher.menu.quickStartMode");
    const placement = locateTile(snapshot.layout, game.gameId);
    const currentSize = placement?.tile.size ?? null;
    const currentGroupId = placement ? snapshot.layout.groups[placement.groupIndex]?.id ?? null : null;
    const modeLabel = game.effectiveLaunchMode === "quickStart"
        ? t("launcher.menu.quickStartMode")
        : t("launcher.menu.startMode");
    const restriction = game.saveStatus?.restrictions?.continue ?? actions.restriction;
    const launch: MenuEntry[] = [
        {
            kind: "item",
            label: t("launcher.menu.start"),
            icon: <Play className="h-4 w-4" />,
            hint: game.effectiveLaunchMode === "start" ? t("launcher.menu.defaultHint") : undefined,
            emphasis: game.effectiveLaunchMode === "start",
            detail: t("launcher.menu.startDetail"),
            onSelect: () => void actions.launch(game, "start"),
        },
        {
            kind: "item",
            label: t("launcher.menu.quickStart"),
            icon: <FastForward className="h-4 w-4" />,
            hint: game.effectiveLaunchMode === "quickStart" ? t("launcher.menu.defaultHint") : undefined,
            emphasis: game.effectiveLaunchMode === "quickStart",
            detail: t("launcher.menu.quickStartDetail"),
            disabled: !game.capabilities.quickStart,
            onSelect: () => void actions.launch(game, "quickStart"),
        },
        {
            kind: "item",
            label: t("launcher.menu.continue"),
            icon: <History className="h-4 w-4" />,
            disabled: !canContinue(game, restriction),
            hint: game.saveStatus?.restrictions?.continue
                ?? (actions.restriction === undefined && game.latestSaveAt ? formatRelative(game.latestSaveAt) : undefined),
            detail: restriction ?? actions.review ?? continueDetail(game),
            onSelect: () => void actions.launch(game, "continue"),
        },
    ];
    const manage: MenuEntry[] = [
        {
            kind: "submenu",
            label: t("launcher.menu.defaultLaunchMode"),
            icon: <MousePointerClick className="h-4 w-4" />,
            hint: modeLabel,
            entries: [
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
            ],
        },
        {
            kind: "submenu",
            label: t("launcher.menu.tileSize"),
            icon: <Grid2x2 className="h-4 w-4" />,
            hint: currentSize ? t(`launcher.tile.size.${currentSize}`) : undefined,
            disabled: currentSize === null,
            entries: TILE_SIZES.map(size => ({
                kind: "item" as const,
                label: t(`launcher.tile.size.${size}`),
                checked: currentSize === size,
                onSelect: () => actions.resize(game, size),
            })),
        },
        {
            kind: "submenu",
            label: t("launcher.menu.moveToGroup"),
            icon: <FolderInput className="h-4 w-4" />,
            disabled: placement === null,
            entries: [
                ...snapshot.layout.groups.map(group => ({
                    kind: "item" as const,
                    label: group.name || t("launcher.group.unnamed"),
                    // Unnamed groups would read the same; the first game tells them apart.
                    hint: group.name
                        ? undefined
                        : snapshot.games.find(entry => entry.gameId === group.tiles[0]?.gameId)?.title,
                    checked: group.id === currentGroupId,
                    disabled: group.id === currentGroupId,
                    onSelect: () => actions.moveToGroup(game, group.id),
                })),
                { kind: "separator" as const },
                {
                    kind: "item" as const,
                    label: t("launcher.menu.newGroup"),
                    icon: <Plus className="h-4 w-4" />,
                    onSelect: () => actions.moveToNewGroup(game),
                },
            ],
        },
        { kind: "separator" },
        { kind: "item", label: t("launcher.menu.saves"), hint: actions.review, icon: <Archive className="h-4 w-4" />, onSelect: () => actions.openSaves(game) },
        { kind: "item", label: t("launcher.menu.info"), icon: <Info className="h-4 w-4" />, onSelect: () => actions.openInfo(game) },
        ...(snapshot.features.boothMode === true
            ? [{
                  kind: "item" as const,
                  label: t("settings.booth.menu"),
                  icon: <Presentation className="h-4 w-4" />,
                  hint: snapshot.booth && !snapshot.booth.pinConfigured
                      ? t("settings.booth.pinRequiredHint")
                      : undefined,
                  onSelect: () => actions.startBooth(game),
              }]
            : []),
        { kind: "separator" },
        {
            kind: "item",
            label: t("launcher.menu.remove"),
            icon: <Trash2 className="h-4 w-4" />,
            danger: true,
            onSelect: () => void actions.removeGame(game),
        },
    ];
    return { launch, manage };
}
