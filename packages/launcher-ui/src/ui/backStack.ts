import { useEffect, useRef } from "react";
import { getLauncher } from "../api";

/**
 * The layers the system Back gesture closes, newest last: sheets, full pages, the search bar.
 *
 * While any layer is open the page asks the host for Back (`setBackHandler`), and Back closes the
 * newest one. With none open the host keeps Back and leaves the app as usual. Hosts without a Back
 * gesture (desktop) do not implement the pair, and the stack only orders the layers.
 */
type Layer = { close: () => void };

const stack: Layer[] = [];
let subscribed = false;
let claimed = false;

function sync(): void {
    const api = getLauncher();
    if (!subscribed && api.onBack) {
        subscribed = true;
        api.onBack(() => {
            const top = stack[stack.length - 1];
            if (top) {
                top.close();
            } else {
                // Nothing left to close: hand Back back rather than swallow it.
                claimed = false;
                api.setBackHandler?.(false);
            }
        });
    }
    const wanted = stack.length > 0;
    if (wanted !== claimed) {
        claimed = wanted;
        api.setBackHandler?.(wanted);
    }
}

/** Puts a layer on the Back stack while `open` is true; Back calls `onBack`. */
export function useBackLayer(open: boolean, onBack: () => void): void {
    const latest = useRef(onBack);
    latest.current = onBack;
    useEffect(() => {
        if (!open) {
            return;
        }
        const layer: Layer = { close: () => latest.current() };
        stack.push(layer);
        sync();
        return () => {
            const index = stack.indexOf(layer);
            if (index >= 0) {
                stack.splice(index, 1);
            }
            sync();
        };
    }, [open]);
}

