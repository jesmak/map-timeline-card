/**
 * The card's configuration (README.md#options), checked when it is set. A value that can't be used throws, so Home
 * Assistant shows what is wrong in place of the card instead of a map quietly drawn some other way.
 */
import { removedOptions } from "./list-size";
import { browserLanguage, translate } from "./localize/localize";
import { validXyzUrl } from "./xyz";

export const MAP_STYLES = ["default", "colorful", "natural", "muted", "gray", "toner"] as const;
export type MapStyle = (typeof MAP_STYLES)[number];

export const SOURCE_TYPES = ["wms", "wmts", "xyz", "rainviewer", "geojson", "geo_location"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/** Sources drawn as points and shapes, each at its own time, rather than as frames of images. */
export function isFeatureSource(type: SourceType): boolean {
    return type === "geojson" || type === "geo_location";
}

export const RAINVIEWER_LAYERS = ["radar", "satellite"] as const;

/** In the full layout the player is under the map, in the compact one a single line over it. */
export const LAYOUTS = ["full", "compact"] as const;
export type Layout = (typeof LAYOUTS)[number];

/** The map's height in a sections view's rows, the header and the full layout's player not counted. */
export const DEFAULT_MAP_ROWS: Record<Layout, number> = { full: 5, compact: 4 };
export const MIN_MAP_ROWS = 3;
export const MAX_MAP_ROWS = 12;
/** The map's least height in pixels, in which its buttons have room. */
export const MIN_MAP_HEIGHT = 180;
export const DEFAULT_ZOOM = 8;
export const DEFAULT_REGION_ZOOM = 5;
export const MAX_ZOOM = 18;
/** Minutes of the sources' time played in a second. */
export const DEFAULT_SPEED = 10;
export const DEFAULT_HISTORY_MINUTES = 120;
/** How many of its steps a source may go without a new frame before its toggle warns. */
export const DEFAULT_STALE_STEPS = 3;
/**
 * The step of a source whose times give no period, such as a WMS range with only a start and an end, an XYZ source's
 * step, and how often a GeoJSON source is read again.
 */
export const DEFAULT_STEP_MINUTES = 5;
/** How long a feature (a geo_location entity, or a GeoJSON point, line or area) stays on the map after its time. */
export const DEFAULT_VISIBLE_MINUTES = 30;
export const DEFAULT_TIME_ATTRIBUTE = "publication_date";

const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;

export interface SourceOptions {
    type: SourceType;
    /** The name on its toggle. */
    name: string;
    /** An mdi icon for its toggle, or "" for the type's own. */
    icon: string;
    url: string;
    /** A WMS or WMTS layer's name, or a RainViewer API's `radar` or `satellite`. */
    layer: string;
    /** A WMS or WMTS server's style to draw with, or "" for the first or default it lists. */
    style: string;
    /** A RainViewer API's colour scheme, or null for the first it lists. */
    colorScheme: number | null;
    /** The deepest zoom its server has tiles for, drawn enlarged past it, or null for any. */
    maxZoom: number | null;
    historyMinutes: number;
    opacity: number;
    /** A legend image of the user's own, false for none, or null for the source's own. */
    legend: string | false | null;
    /** Credits of the user's own, or "" for what the source gives. */
    attribution: string;
    staleSteps: number;
    stepMinutes: number;
    /** How far behind now an XYZ source's newest frame is. */
    delayMinutes: number;
    /** A GeoJSON feature's property its time is in, or "" for features shown at every moment. */
    timeProperty: string;
    /** A geo_location source's entities by their `source` attribute, or "" for every one. */
    entitySource: string;
    /** The attribute a geo_location entity's time is in. */
    timeAttribute: string;
    visibleMinutes: number;
    /** A mark above the timeline for each feature with a time. */
    timelineMarks: boolean;
    /** The colour of a feature that names none of its own, as a hex colour, or "" for the theme's primary colour. */
    color: string;
}

export interface CardOptions {
    layout: Layout;
    /** "" when there is none. */
    title: string;
    icon: string;
    /** The zone the map centres on, or "" for Home Assistant's home. */
    zone: string;
    zoom: number;
    regionZoom: number;
    mapStyle: MapStyle;
    mapRows: number;
    /** The map's height in pixels, for a dashboard fitted by the pixel; null = `mapRows`. */
    mapHeight: number | null;
    speed: number;
    sources: SourceOptions[];
}

/**
 * An error for a value that can't be used, in the browser's language: the card has no `hass` yet when it is configured.
 * A name in braces with no value is left as it is, as the XYZ address's own `{z}`, `{x}` and `{y}` are in its text.
 */
export function invalid(key: string, values: Record<string, string | number> = {}): Error {
    const text = translate(browserLanguage(), `config.invalid_${key}`);
    return new Error(text.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match)));
}

export function parseOptions(raw: unknown): CardOptions {
    const config = isRecord(raw) ? raw : {};
    if (!Array.isArray(config.sources)) throw invalid("sources");
    const removed = removedOptions(config);
    if (removed.length) throw invalid("removed", { options: removed.join(", ") });
    const layout = parseChoice(config.layout, LAYOUTS, "full", "layout");
    return {
        layout,
        title: typeof config.title === "number" ? String(config.title) : text(config.title),
        icon: text(config.icon),
        zone: parseZone(config.zone),
        zoom: parseZoom(config.zoom, DEFAULT_ZOOM, "zoom"),
        regionZoom: parseZoom(config.region_zoom, DEFAULT_REGION_ZOOM, "region_zoom"),
        mapStyle: parseChoice(config.map_style, MAP_STYLES, "default", "map_style"),
        mapRows: parseNumber(
            config.map_rows,
            DEFAULT_MAP_ROWS[layout],
            (value) => Number.isInteger(value) && value >= MIN_MAP_ROWS && value <= MAX_MAP_ROWS,
            "map_rows",
            { min: MIN_MAP_ROWS, max: MAX_MAP_ROWS },
        ),
        mapHeight: parseOptional(config.map_height, (value) => value >= MIN_MAP_HEIGHT, "map_height", { min: MIN_MAP_HEIGHT }),
        speed: parseNumber(config.speed, DEFAULT_SPEED, (value) => value > 0, "speed"),
        sources: config.sources.map((entry, index) => parseSource(isRecord(entry) ? entry : {}, index)),
    };
}

function parseSource(source: Record<string, unknown>, index: number): SourceOptions {
    const where = { n: index + 1 };
    const type = parseChoice(source.type, SOURCE_TYPES, undefined, "type", where);
    // A geo_location source reads Home Assistant's own entities, and has neither an address nor a layer.
    const url = type === "geo_location" ? "" : text(source.url);
    // A GeoJSON file may be Home Assistant's own, such as /local/points.geojson, which an address without its host
    // finds from home and away alike.
    const address = type === "geojson" ? /^(?:https?:\/\/|\/)\S+$/ : /^https?:\/\/\S+$/;
    if (type !== "geo_location" && !address.test(url)) throw invalid("url", where);
    if (type === "xyz" && !validXyzUrl(url)) throw invalid("xyz_url", where);
    const layer =
        type === "rainviewer"
            ? parseChoice(source.layer, RAINVIEWER_LAYERS, "radar", "rainviewer_layer", where)
            : type === "wms" || type === "wmts"
              ? text(source.layer)
              : "";
    if ((type === "wms" || type === "wmts") && !layer) throw invalid("layer", where);
    const entitySource = text(source.source);
    return {
        type,
        name: text(source.name) || layer || entitySource || type,
        icon: text(source.icon),
        url,
        layer,
        style: text(source.style),
        colorScheme: parseOptional(source.color_scheme, (value) => Number.isInteger(value) && value >= 0, "color_scheme", where),
        maxZoom: parseOptional(source.max_zoom, (value) => Number.isInteger(value) && value >= 0 && value <= 22, "max_zoom", where),
        historyMinutes: parseNumber(source.history_minutes, DEFAULT_HISTORY_MINUTES, (value) => value >= 0, "history_minutes", where),
        opacity: parseNumber(source.opacity, 1, (value) => value > 0 && value <= 1, "opacity", where),
        legend: parseLegend(source.legend, where),
        attribution: text(source.attribution),
        staleSteps: parseNumber(source.stale_steps, DEFAULT_STALE_STEPS, (value) => value >= 1, "stale_steps", where),
        stepMinutes: parseNumber(source.step_minutes, DEFAULT_STEP_MINUTES, (value) => value >= 1, "step_minutes", where),
        delayMinutes: parseNumber(source.delay_minutes, 0, (value) => value >= 0, "delay_minutes", where),
        timeProperty: text(source.time_property),
        entitySource,
        timeAttribute: text(source.time_attribute) || DEFAULT_TIME_ATTRIBUTE,
        visibleMinutes: parseNumber(source.visible_minutes, DEFAULT_VISIBLE_MINUTES, (value) => value > 0, "visible_minutes", where),
        timelineMarks: parseFlag(source.timeline_marks, "timeline_marks", where),
        color: parseColor(source.color, where),
    };
}

function parseFlag(value: unknown, key: string, where: { n: number }): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === "boolean") return value;
    throw invalid(key, where);
}

/** Hex only: the colour is given to MapLibre's markers and the timeline's marks alike. */
function parseColor(value: unknown, where: { n: number }): string {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim())) return value.trim();
    throw invalid("color", where);
}

function parseZone(value: unknown): string {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value === "string" && ENTITY_ID.test(value.trim()) && value.trim().startsWith("zone.")) return value.trim();
    throw invalid("zone", { value: String(value) });
}

function parseZoom(value: unknown, fallback: number, name: string): number {
    return parseNumber(value, fallback, (zoom) => zoom >= 0 && zoom <= MAX_ZOOM, "zoom", { name, max: MAX_ZOOM });
}

function parseLegend(value: unknown, where: { n: number }): string | false | null {
    if (value === undefined || value === null || value === true) return null;
    if (value === false) return false;
    if (typeof value === "string" && /^https?:\/\/\S+$/.test(value.trim())) return value.trim();
    throw invalid("legend", where);
}

function parseChoice<T extends string>(
    value: unknown,
    choices: readonly T[],
    fallback: T | undefined,
    key: string,
    values: Record<string, string | number> = {},
): T {
    if ((value === undefined || value === null) && fallback !== undefined) return fallback;
    if ((choices as readonly unknown[]).includes(value)) return value as T;
    throw invalid(key, { ...values, values: choices.join(", ") });
}

function parseNumber(
    value: unknown,
    fallback: number,
    valid: (value: number) => boolean,
    key: string,
    values: Record<string, string | number> = {},
): number {
    if (value === undefined || value === null || value === "") return fallback;
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (Number.isFinite(parsed) && valid(parsed)) return parsed;
    throw invalid(key, values);
}

/** A number left out, or left empty in YAML, is null. */
function parseOptional(
    value: unknown,
    valid: (value: number) => boolean,
    key: string,
    values: Record<string, string | number>,
): number | null {
    if (value === undefined || value === null || value === "") return null;
    return parseNumber(value, 0, valid, key, values);
}

function text(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
