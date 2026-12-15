import { useEffect, useRef, useState } from "react";
import type { SaveLocationReview, SaveRecovery } from "@narraleaf/player-launcher-protocol";
import { getLauncher } from "../api";
import { t } from "../i18n";
import { evidenceLines } from "../saveStatus";
import { Button } from "../ui/controls";

export function ReviewedFiles({ review }: { review: SaveLocationReview }) {
    return <div className="space-y-3">
        {review.files.map(file => <div key={file.path} className="rounded-md border p-3">
            <strong>{t(file.role === "main" ? "saves.locationReview.write" : `saves.${file.role}`)}</strong>
            <div className="select-text font-mono">{file.path}</div>
            <div className="select-text">{t("saves.locationReview.version", { version: file.version, sha256: file.sha256 })}</div>
            {file.latest && <div>{t("saves.locationReview.latest", { time: file.latest })}</div>}
            {evidenceLines(file.evidence).map((line, index) => <div key={index}>{line}</div>)}
        </div>)}
    </div>;
}

export function LocationReview(props: {
    gameId: string;
    mode: NonNullable<SaveRecovery["locationReview"]>;
    onResolved: () => void;
}) {
    const { reviewSaveLocation, confirmSaveLocation, cancelSaveLocation } = getLauncher();
    const [review, setReview] = useState<SaveLocationReview | null>(null);
    const [selected, setSelected] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const active = useRef(true);
    const token = useRef<string | null>(null);
    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
            if (token.current) void cancelSaveLocation?.(token.current).catch(() => {});
        };
    }, [cancelSaveLocation]);
    if (props.mode !== "current") return <div role="alert" className="space-y-2 text-sm">
        {props.mode !== "linked" && <p>{t("saves.locationReview.settings")}</p>}
        {props.mode !== "settings" && <p>{t("saves.locationReview.linked")}</p>}
    </div>;
    if (!reviewSaveLocation || !confirmSaveLocation || !cancelSaveLocation) return null;

    const run = async (action: "review" | "confirm" | "cancel") => {
        setBusy(true);
        setMessage("");
        setSelected(false);
        try {
            if (action === "review") {
                const result = await reviewSaveLocation(props.gameId);
                if (!result.ok) setMessage(result.error.message);
                else {
                    if (!active.current) await cancelSaveLocation(result.value.id);
                    else {
                        token.current = result.value.id;
                        setReview(result.value);
                    }
                }
            } else if (review) {
                const result = await (action === "confirm" ? confirmSaveLocation : cancelSaveLocation)(review.id);
                token.current = null;
                setReview(null);
                if (!result.ok) setMessage(result.error.message);
                else if (active.current && action === "confirm") props.onResolved();
            }
        } catch {
            setReview(null);
            setMessage(t("errors.saveReadFailed"));
        } finally { setBusy(false); }
    };
    return <section className="min-w-0 space-y-3 rounded-lg border p-4 text-sm [overflow-wrap:anywhere]">
        <p>{t("saves.locationReview.current")}</p>
        {message && <p role="alert" className="whitespace-pre-wrap select-text">{message}</p>}
        {!review ? <Button size="sm" disabled={busy} onClick={() => void run("review")}>
            {t("saves.locationReview.check")}
        </Button> : <>
            <ReviewedFiles review={review} />
            <label className="flex items-center gap-2">
                <input type="checkbox" checked={selected} disabled={busy} onChange={event => setSelected(event.target.checked)} />
                {t("saves.locationReview.select", { directory: review.destination })}
            </label>
            <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => void run("cancel")}>{t("common.cancel")}</Button>
                <Button size="sm" disabled={busy || !selected} onClick={() => void run("confirm")}>
                    {t("saves.locationReview.confirm")}
                </Button>
            </div>
        </>}
    </section>;
}
