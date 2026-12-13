import type { CSSProperties } from "react";
import type { LibraryGame } from "@narraleaf/player-launcher-protocol";
import { accentOf, initialOf } from "../format";
import { cn } from "../ui/cn";

/**
 * A game's picture, at one of two shapes.
 *
 * - `cover`: a tile face of any shape. The packaged wide or large art when there is one (`prefer`
 *   picks which is tried first, so a square tile reaches for the square art), otherwise a gradient
 *   in the game's accent colour with its tile icon (or its initial) in the middle.
 * - `icon`: a small square for lists. The tile icon when there is one, otherwise the initial on the
 *   accent colour, like Studio's project monograms.
 *
 * This is media, not chrome: like Studio's thumbnails and monograms it keeps its own dark colours
 * in both themes, because the art a game ships with does not change with the reader's OS.
 */
export function GameArt(props: {
    game: LibraryGame;
    variant: "cover" | "icon";
    prefer?: "wide" | "large";
    /** Scales the fallback initial with the tile instead of a fixed size. */
    initialClassName?: string | undefined;
    className?: string;
}) {
    const { game } = props;
    const accent = accentOf(game);
    const style = { "--art-accent": accent } as CSSProperties;

    if (props.variant === "icon") {
        const icon = game.iconUrls.tile;
        return (
            <span
                aria-hidden
                className={cn("relative flex shrink-0 items-center justify-center overflow-hidden", props.className)}
                style={{ ...style, backgroundColor: icon ? undefined : accent }}
            >
                {icon ? (
                    <img src={icon} alt="" draggable={false} className="h-full w-full object-cover" />
                ) : (
                    <span className="text-[max(11px,0.6em)] font-medium leading-none text-white/90">{initialOf(game.title)}</span>
                )}
            </span>
        );
    }

    const cover = props.prefer === "large"
        ? game.iconUrls.large ?? game.iconUrls.wide
        : game.iconUrls.wide ?? game.iconUrls.large;
    const emblem = game.iconUrls.tile;
    return (
        <span aria-hidden className={cn("relative block overflow-hidden", props.className)} style={style}>
            {cover ? (
                <img src={cover} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
            ) : (
                <span
                    className="absolute inset-0 flex items-center justify-center"
                    style={{
                        background: [
                            "radial-gradient(120% 100% at 15% 0%, color-mix(in srgb, var(--art-accent) 70%, transparent), transparent 58%)",
                            "linear-gradient(135deg, color-mix(in srgb, var(--art-accent) 55%, #0b0d12), #0b0d12 82%)",
                        ].join(", "),
                    }}
                >
                    {emblem ? (
                        <img src={emblem} alt="" draggable={false} className="max-h-[44%] max-w-[36%] rounded-md object-contain" />
                    ) : (
                        <span className={cn("text-5xl font-semibold leading-none text-white/85", props.initialClassName)}>
                            {initialOf(game.title)}
                        </span>
                    )}
                </span>
            )}
        </span>
    );
}
