import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Merge class names so a caller's `className` reliably overrides a component's base classes.
 * The same helper as Studio's `lib/utils/cn`.
 */
export function cn(...inputs: ClassValue[]): string {
    return twMerge(clsx(inputs));
}
