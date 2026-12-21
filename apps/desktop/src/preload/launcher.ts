import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
    GameRuntimeState,
    LauncherApi,
    LauncherToast,
} from "@narraleaf/player-launcher-protocol";

/**
 * The launcher page's only privileged surface.
 *
 * It exposes a narrow, typed API rather than `ipcRenderer`, so the page cannot call game channels or
 * arbitrary IPC channels. Main validates the sender again before doing anything.
 *
 * Channel names are repeated here rather than imported: the preload runs sandboxed, where a
 * `require` of another module is unavailable, and a shared import would make the bundler emit a
 * chunk file this environment cannot load. They must match `LAUNCHER_CHANNEL`.
 */
const CHANNEL = {
    snapshot: "launcher:snapshot",
    installFromDialog: "launcher:installFromDialog",
    installPaths: "launcher:installPaths",
    removeGame: "launcher:removeGame",
    launchGame: "launcher:launchGame",
    setGameLaunchMode: "launcher:setGameLaunchMode",
    setSettings: "launcher:setSettings",
    setLayout: "launcher:setLayout",
    setBoothSettings: "launcher:setBoothSettings",
    setBoothPin: "launcher:setBoothPin",
    startBooth: "launcher:startBooth",
    chooseSaveLocation: "launcher:chooseSaveLocation",
    resetSaveLocation: "launcher:resetSaveLocation",
    revealSaveLocation: "launcher:revealSaveLocation",
    reviewSaveLocation: "launcher:reviewSaveLocation",
    confirmSaveLocation: "launcher:confirmSaveLocation",
    cancelSaveLocation: "launcher:cancelSaveLocation",
    listSaves: "launcher:listSaves",
    readSavePreview: "launcher:readSavePreview",
    deleteSave: "launcher:deleteSave",
    exportSave: "launcher:exportSave",
    importSave: "launcher:importSave",
    revealSave: "launcher:revealSave",
    revealGameFolder: "launcher:revealGameFolder",
    revealDataFolder: "launcher:revealDataFolder",
    listGameVersions: "launcher:listGameVersions",
    activateGameVersion: "launcher:activateGameVersion",
    openExternal: "launcher:openExternal",
    libraryChanged: "launcher:libraryChanged",
    gameStateChanged: "launcher:gameStateChanged",
    toast: "launcher:toast",
} as const;

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: T): void => listener(value);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
}

const api: LauncherApi = {
    getSnapshot: () => ipcRenderer.invoke(CHANNEL.snapshot),
    installFromDialog: () => ipcRenderer.invoke(CHANNEL.installFromDialog),
    installPaths: paths => ipcRenderer.invoke(CHANNEL.installPaths, paths),
    removeGame: gameId => ipcRenderer.invoke(CHANNEL.removeGame, gameId),
    launchGame: request => ipcRenderer.invoke(CHANNEL.launchGame, request),
    setGameLaunchMode: (gameId, mode) =>
        ipcRenderer.invoke(CHANNEL.setGameLaunchMode, gameId, mode),
    setSettings: patch => ipcRenderer.invoke(CHANNEL.setSettings, patch),
    setLayout: layout => ipcRenderer.invoke(CHANNEL.setLayout, layout),
    setBoothSettings: patch => ipcRenderer.invoke(CHANNEL.setBoothSettings, patch),
    setBoothPin: pin => ipcRenderer.invoke(CHANNEL.setBoothPin, pin),
    startBooth: gameId => ipcRenderer.invoke(CHANNEL.startBooth, gameId),
    chooseSaveLocation: () => ipcRenderer.invoke(CHANNEL.chooseSaveLocation),
    resetSaveLocation: () => ipcRenderer.invoke(CHANNEL.resetSaveLocation),
    revealSaveLocation: () => ipcRenderer.invoke(CHANNEL.revealSaveLocation),
    reviewSaveLocation: gameId => ipcRenderer.invoke(CHANNEL.reviewSaveLocation, gameId),
    confirmSaveLocation: id => ipcRenderer.invoke(CHANNEL.confirmSaveLocation, id),
    cancelSaveLocation: id => ipcRenderer.invoke(CHANNEL.cancelSaveLocation, id),
    listSaves: gameId => ipcRenderer.invoke(CHANNEL.listSaves, gameId),
    readSavePreview: (gameId, id) =>
        ipcRenderer.invoke(CHANNEL.readSavePreview, gameId, id),
    deleteSave: (gameId, id) => ipcRenderer.invoke(CHANNEL.deleteSave, gameId, id),
    exportSave: gameId => ipcRenderer.invoke(CHANNEL.exportSave, gameId),
    importSave: gameId => ipcRenderer.invoke(CHANNEL.importSave, gameId),
    revealSave: gameId => ipcRenderer.invoke(CHANNEL.revealSave, gameId),
    revealGameFolder: gameId => ipcRenderer.invoke(CHANNEL.revealGameFolder, gameId),
    revealDataFolder: () => ipcRenderer.invoke(CHANNEL.revealDataFolder),
    listGameVersions: gameId => ipcRenderer.invoke(CHANNEL.listGameVersions, gameId),
    activateGameVersion: (gameId, installId) =>
        ipcRenderer.invoke(CHANNEL.activateGameVersion, gameId, installId),
    openExternal: url => ipcRenderer.invoke(CHANNEL.openExternal, url),
    pathForFile: file => webUtils.getPathForFile(file as File),
    onLibraryChanged: listener => subscribe<void>(CHANNEL.libraryChanged, () => listener()),
    onGameStateChanged: listener =>
        subscribe<GameRuntimeState>(CHANNEL.gameStateChanged, listener),
    onToast: listener => subscribe<LauncherToast>(CHANNEL.toast, listener),
};

contextBridge.exposeInMainWorld("launcher", api);
