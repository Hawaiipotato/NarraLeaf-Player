// A tiny game that exercises Host API v1 the way a Studio export does, for checking a Player by hand
// or from a test harness. Everything it learns is shown on screen and kept in window.__e2e.
(() => {
    const host = window.__NL_PLAYER_HOST__;
    const LINES = [
        { speaker: "Mio", text: "The station clock stopped at seven again." },
        { speaker: "", text: "Nobody on the platform seemed to notice." },
        { speaker: "Ren", text: "Then we wait for the train that never comes." },
        { speaker: "Mio", text: "Quick start lands here, on the fourth line." },
        { speaker: "", text: "The last line. Save here and continue later." },
    ];
    const $ = id => document.getElementById(id);
    const state = { index: 0, started: Date.now(), log: [] };
    window.__e2e = state;

    const log = message => {
        state.log.push(message);
        $("log").textContent = state.log.join("\n");
    };
    const render = () => {
        const line = LINES[Math.min(state.index, LINES.length - 1)];
        $("speaker").textContent = line.speaker;
        $("line").textContent = line.text;
    };
    const call = async (method, params) => {
        const response = await host.request(method, params);
        if (!response.ok) {
            throw new Error(`${method}: ${response.error.code} ${response.error.message}`);
        }
        return response.result;
    };
    const capture = () => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 180;
        const context = canvas.getContext("2d");
        context.fillStyle = "#1b232b";
        context.fillRect(0, 0, 320, 180);
        context.fillStyle = "#40a8c4";
        context.font = "20px sans-serif";
        context.fillText(`Line ${state.index + 1}`, 16, 40);
        context.fillStyle = "#e8eef2";
        context.font = "14px sans-serif";
        context.fillText(LINES[state.index].text.slice(0, 40), 16, 80);
        return canvas.toDataURL("image/png");
    };
    const save = async id => {
        const line = LINES[state.index];
        await call("saves.write", {
            id,
            savedGame: { meta: { lastSentence: line.text, ...(line.speaker ? { lastSpeaker: line.speaker } : {}) }, state: { index: state.index } },
            capture: capture(),
            metadata: { from: location.hostname },
            compatibility: { protocol: 1, storyId: "e2e", storyHash: "e2e-1", gameVersion: "1.0.0" },
            playtimeSeconds: Math.round((Date.now() - state.started) / 100) / 10,
        });
        log(`saved ${id} at line ${state.index + 1}`);
    };

    const checkIsolation = async () => {
        // IndexedDB belongs to this origin alone: list what is there, then add this game's key.
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open("e2e", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("marks");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const keys = await new Promise(resolve => {
            const request = db.transaction("marks").objectStore("marks").getAllKeys();
            request.onsuccess = () => resolve(request.result);
        });
        state.indexedDbKeys = keys;
        log(`indexedDB keys before: ${JSON.stringify(keys)}`);
        db.transaction("marks", "readwrite").objectStore("marks").put(Date.now(), location.hostname);

        // Another game's origin must not answer this page.
        const other = location.hostname.startsWith("narraleaf.fixture.") ? "narraleaf.e2e-b.game.localhost" : "narraleaf.fixture.game.localhost";
        try {
            const response = await fetch(`https://${other}/index.html`);
            state.crossOrigin = `status ${response.status}`;
        } catch (error) {
            state.crossOrigin = "blocked";
        }
        log(`fetch other game: ${state.crossOrigin}`);

        // A same-origin subframe must get no answer from the host.
        window.addEventListener("message", event => {
            if (event.origin === location.origin && event.data && event.data.subframe) {
                state.subframe = event.data.subframe;
                log(`subframe host request: ${state.subframe}`);
            }
        });
        const frame = document.createElement("iframe");
        frame.src = "frame.html";
        document.body.appendChild(frame);
    };

    const start = async () => {
        if (!host) {
            $("launch").textContent = "No Host API: running outside a Player";
            render();
            return;
        }
        const info = await call("host.info");
        const options = await call("launch.options");
        state.info = info;
        state.options = options;
        $("title").textContent = document.title = `E2E ${location.hostname.split(".")[1]}`;
        $("launch").textContent = `${info.platform} · protocol ${info.protocol} · mode ${options.mode}${options.saveId ? ` (${options.saveId})` : ""}`;
        log(`capabilities: ${info.capabilities.join(", ")}`);
        if (options.mode === "continue") {
            const record = options.saveId ? await call("saves.read", { id: options.saveId }) : null;
            const index = record && record.savedGame && record.savedGame.state && Number(record.savedGame.state.index);
            state.index = Number.isInteger(index) && index >= 0 && index < LINES.length ? index : 0;
            state.continuedFrom = record ? record.savedGame.meta && record.savedGame.meta.lastSentence : null;
            log(`continued from ${options.saveId}: "${state.continuedFrom}"`);
        } else if (options.mode === "quickStart") {
            state.index = 3;
        }
        const visits = (await call("persistence.getValue", { key: "visits" })) ?? 0;
        await call("persistence.setValue", { key: "visits", value: visits + 1 });
        state.visits = visits + 1;
        log(`visits: ${state.visits}`);
        const saves = await call("saves.list");
        log(`saves: ${saves.map(save => save.id).join(", ") || "none"}`);
        const unknown = await host.request("progress.read");
        log(`progress.read: ${unknown.ok ? "ok" : unknown.error.code}`);
        render();
        await checkIsolation();
    };

    $("next").onclick = () => {
        state.index = Math.min(state.index + 1, LINES.length - 1);
        render();
    };
    $("save").onclick = () => save("slot-1").catch(error => log(String(error)));
    $("autosave").onclick = () => save("@autosave.0").catch(error => log(String(error)));
    $("restart").onclick = () => call("app.restart").catch(error => log(String(error)));
    $("close").onclick = () => call("app.close").catch(error => log(String(error)));
    start().catch(error => log(String(error)));
})();
