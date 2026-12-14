// `window.launcher` for the launcher page on Android. Injected at document start, only into
// https://launcher.player.localhost. Each call goes to LauncherBridge.kt through the
// `__nlLauncherBridge` message channel with a request id; events come back on the same channel.
(() => {
    if (window.launcher) {
        return;
    }
    let channel = null;
    let nextId = 1;
    const pending = new Map();
    const listeners = { libraryChanged: new Set(), gameStateChanged: new Set(), toast: new Set(), back: new Set() };
    // Toasts that arrive before the page subscribes (the result of a package opened from another app
    // while the launcher was starting) are kept and handed to the first toast listener.
    const earlyToasts = [];

    const ensure = () => {
        if (channel) {
            return channel;
        }
        const candidate = globalThis.__nlLauncherBridge;
        if (!candidate) {
            return null;
        }
        candidate.onmessage = event => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            if (typeof message.id === "number") {
                const resolve = pending.get(message.id);
                if (resolve) {
                    pending.delete(message.id);
                    resolve(message.result);
                }
                return;
            }
            const set = listeners[message.event];
            if (message.event === "toast" && set.size === 0) {
                if (earlyToasts.length < 10) {
                    earlyToasts.push(message.payload);
                }
                return;
            }
            if (set) {
                for (const listener of [...set]) {
                    try {
                        listener(message.payload);
                    } catch (error) {
                        console.error(error);
                    }
                }
            }
        };
        channel = candidate;
        return channel;
    };
    ensure();

    const call = (method, ...args) => new Promise((resolve, reject) => {
        const target = ensure();
        if (!target) {
            reject(new Error("The launcher bridge is not available"));
            return;
        }
        const id = nextId++;
        pending.set(id, resolve);
        target.postMessage(JSON.stringify({ id, method, args }));
    });
    const subscribe = (name, listener) => {
        listeners[name].add(listener);
        if (name === "toast" && earlyToasts.length > 0) {
            const held = earlyToasts.splice(0);
            queueMicrotask(() => held.forEach(payload => listener(payload)));
        }
        return () => {
            listeners[name].delete(listener);
        };
    };

    // Read the startup batch after the subscription exists. Keep a cursor across listener changes
    // so a page remount can consume the rest without replaying earlier notices.
    let recoveryRequested = false;
    let recoveryBatch = [];
    let delivered = 0;
    const deliverRecovery = () => {
        while (listeners.toast.size && delivered < recoveryBatch.length) {
            const payload = recoveryBatch[delivered++];
            for (const listener of [...listeners.toast]) {
                try {
                    listener(payload);
                } catch (error) {
                    console.error(error);
                }
            }
        }
    };
    const subscribeToast = listener => {
        const unsubscribe = subscribe("toast", listener);
        if (recoveryRequested) {
            queueMicrotask(deliverRecovery);
        } else {
            recoveryRequested = true;
            call("getSaveRecoveryNotices").then(result => {
                if (!result?.ok) {
                    recoveryRequested = false;
                    return;
                }
                recoveryBatch = result.value;
                deliverRecovery();
            }).catch(error => {
                recoveryRequested = false;
                console.error(error);
            });
        }
        return unsubscribe;
    };

    const api = {
        getSnapshot: () => call("getSnapshot"),
        installFromDialog: () => call("installFromDialog"),
        installPaths: paths => call("installPaths", paths),
        removeGame: gameId => call("removeGame", gameId),
        launchGame: request => call("launchGame", request),
        setGameLaunchMode: (gameId, mode) => call("setGameLaunchMode", gameId, mode),
        setSettings: patch => call("setSettings", patch),
        setLayout: layout => call("setLayout", layout),
        chooseSaveLocation: () => call("chooseSaveLocation"),
        resetSaveLocation: () => call("resetSaveLocation"),
        revealSaveLocation: () => call("revealSaveLocation"),
        listSaveRecovery: gameId => call("listSaveRecovery", gameId),
        listSaves: gameId => call("listSaves", gameId),
        readSavePreview: (gameId, id) => call("readSavePreview", gameId, id),
        deleteSave: (gameId, id) => call("deleteSave", gameId, id),
        exportSave: gameId => call("exportSave", gameId),
        importSave: gameId => call("importSave", gameId),
        revealSave: gameId => call("revealSave", gameId),
        revealGameFolder: gameId => call("revealGameFolder", gameId),
        revealDataFolder: () => call("revealDataFolder"),
        openExternal: url => call("openExternal", url),
        pathForFile: () => "",
        onLibraryChanged: listener => subscribe("libraryChanged", () => listener()),
        onGameStateChanged: listener => subscribe("gameStateChanged", listener),
        onToast: subscribeToast,
        setBackHandler: enabled => {
            call("setBackHandler", enabled === true).catch(() => undefined);
        },
        onBack: listener => subscribe("back", () => listener()),
    };
    Object.defineProperty(window, "launcher", { value: Object.freeze(api), writable: false, configurable: false });
})();
