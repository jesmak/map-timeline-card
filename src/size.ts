/**
 * The card's height, which follows from its options and from nothing else: the map in rows of a sections view or in
 * pixels, the header when there is one, and in the full layout the player under the map. In the compact one the player
 * is over the map. Held to a height, the map takes what the rest leaves.
 */
import { rowsHeight, wholeRows } from "./list-size";
import type { CardOptions } from "./options";

/** The header with its padding. */
export const HEADER_PX = 60;
/** The full layout's player: its line, the timeline and the times under it, with their padding. */
export const PLAYER_PX = 92;
/** How much of the map's bottom the compact layout's player covers, with its distance from the edge. */
export const COMPACT_PLAYER_PX = 50;
/** The card's border, above and below. */
const BORDER_PX = 2;
/** Held to a height, the least the map keeps, so its buttons have room one above the other. */
const MAP_MIN_PX = 180;

type Sized = Pick<CardOptions, "layout" | "title" | "icon" | "mapRows" | "mapHeight">;

export function hasHeader(options: Pick<CardOptions, "title" | "icon">): boolean {
    return options.title !== "" || options.icon !== "";
}

/** Everything but the map. */
function aroundMap(options: Sized): number {
    return BORDER_PX + (hasHeader(options) ? HEADER_PX : 0) + (options.layout === "full" ? PLAYER_PX : 0);
}

/** The least rows a card can be held to. */
export function minimumRows(options: Sized): number {
    return Math.ceil((aroundMap(options) + MAP_MIN_PX + 8) / 64);
}

/**
 * The card's height in pixels while nothing holds it: whole rows, what they leave over going to the map. A map given in
 * pixels is exactly that high outside a sections view, for a dashboard fitted by the pixel.
 */
export function naturalHeight(options: Sized, layout: string | undefined): number {
    const map = options.mapHeight ?? rowsHeight(options.mapRows) - BORDER_PX;
    const height = aroundMap(options) + map;
    return options.mapHeight !== null && layout !== "grid" ? height : wholeRows(height);
}
