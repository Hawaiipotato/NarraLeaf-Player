// Host API v1 (`window.__NL_PLAYER_HOST__`) for a game page on Android. Injected at document start,
// only into the running game's own origin, with the boot values in place of the marker below.
// Requests go to GameActivity.kt through the `__nlHostBridge` message channel; the host decides
// which game is asking from the frame's origin, never from anything in the request.
((boot) => {
    if (window.__NL_PLAYER_HOST__) {
        return;
    }
    let channel = null;
    let nextId = 1;
    const pending = new Map();

    const ensure = () => {
        if (channel) {
            return channel;
        }
        const candidate = globalThis.__nlHostBridge;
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
            const resolve = pending.get(message.id);
            if (resolve) {
                pending.delete(message.id);
                resolve(message.response);
            }
        };
        channel = candidate;
        return channel;
    };
    ensure();

    const failure = message => ({ ok: false, error: { code: "internal", message } });
    const request = (method, params) => new Promise(resolve => {
        const target = ensure();
        if (!target) {
            resolve(failure("Host bridge unavailable"));
            return;
        }
        const id = nextId++;
        pending.set(id, resolve);
        try {
            target.postMessage(JSON.stringify(params === undefined ? { id, method } : { id, method, params }));
        } catch (error) {
            pending.delete(id);
            resolve(failure(error instanceof Error ? error.message : "Host request failed"));
        }
    });

    const host = Object.freeze({
        protocol: boot.protocol,
        capabilities: Object.freeze([...boot.capabilities]),
        launchOptions: Object.freeze({ ...boot.launchOptions }),
        request,
    });
    Object.defineProperty(window, "__NL_PLAYER_HOST__", { value: host, writable: false, configurable: false });
})(/*__NL_BOOT__*/);
