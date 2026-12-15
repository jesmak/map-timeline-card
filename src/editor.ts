/**
 * The card's visual editor: the layout and the header, the sources, each opening the fields of its type under it, then
 * the map and the playing. The rows or height a card is held to where there is no layout tab, and the map's height in
 * pixels, are set in YAML only.
 */
import { LitElement, html, nothing } from "lit";
import type { TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";

import {
    dropdown,
    editorHelperStyle,
    editorList,
    editorListStyle,
    editorTools,
    helperOf,
    layoutField,
    Typing,
    typedOnly,
    type ItemRow,
} from "./editor-parts";
import type { HomeAssistant } from "./hass";
import { heightStyle } from "./list-size";
import { browserLanguage, translate } from "./localize/localize";
import {
    DEFAULT_HISTORY_MINUTES,
    DEFAULT_MAP_ROWS,
    DEFAULT_REGION_ZOOM,
    DEFAULT_SPEED,
    DEFAULT_STALE_STEPS,
    DEFAULT_STEP_MINUTES,
    DEFAULT_TIME_ATTRIBUTE,
    DEFAULT_VISIBLE_MINUTES,
    DEFAULT_ZOOM,
    LAYOUTS,
    MAP_STYLES,
    MAX_MAP_ROWS,
    MAX_ZOOM,
    MIN_MAP_ROWS,
    RAINVIEWER_LAYERS,
    SOURCE_TYPES,
    type Layout,
    type SourceType,
} from "./options";
import { capabilitiesUrl, listWmsLayers, readCapabilities } from "./wms";
import { listWmtsLayers, readWmtsCapabilities } from "./wmts";

type Source = Record<string, unknown> & { type?: SourceType };

/** Shown in the form but left out of the configuration. The map's rows depend on the layout. */
function cardDefaults(config: Record<string, unknown>): Record<string, unknown> {
    const layout = layoutOf(config);
    return {
        layout: "full",
        map_style: "default",
        zoom: DEFAULT_ZOOM,
        region_zoom: DEFAULT_REGION_ZOOM,
        map_rows: DEFAULT_MAP_ROWS[layout],
        speed: DEFAULT_SPEED,
    };
}

function layoutOf(config: Record<string, unknown>): Layout {
    return config.layout === "compact" ? "compact" : "full";
}

const SOURCE_DEFAULTS: Record<string, unknown> = {
    history_minutes: DEFAULT_HISTORY_MINUTES,
    opacity: 1,
    step_minutes: DEFAULT_STEP_MINUTES,
    stale_steps: DEFAULT_STALE_STEPS,
    delay_minutes: 0,
    visible_minutes: DEFAULT_VISIBLE_MINUTES,
    timeline_marks: false,
    time_attribute: DEFAULT_TIME_ATTRIBUTE,
    show_legend: true,
};

/** Each type's fields: those that say what the source is, and the rarely needed ones behind Advanced. */
const SOURCE_FIELDS: Record<SourceType, { main: string[]; advanced: string[] }> = {
    wms: {
        main: ["url", "layer", "style"],
        advanced: ["history_minutes", "opacity", "max_zoom", "step_minutes", "stale_steps", "show_legend", "legend", "attribution"],
    },
    wmts: {
        main: ["url", "layer", "style"],
        advanced: ["history_minutes", "opacity", "max_zoom", "step_minutes", "stale_steps", "show_legend", "legend", "attribution"],
    },
    xyz: { main: ["url", "step_minutes", "delay_minutes"], advanced: ["history_minutes", "opacity", "max_zoom", "legend", "attribution"] },
    rainviewer: {
        main: ["url", "layer", "color_scheme"],
        advanced: ["history_minutes", "opacity", "max_zoom", "stale_steps", "legend", "attribution"],
    },
    geojson: {
        main: ["url", "time_property", "visible_minutes", "timeline_marks", "color"],
        advanced: ["history_minutes", "step_minutes", "legend", "attribution"],
    },
    geo_location: {
        main: ["source", "visible_minutes", "timeline_marks", "color"],
        advanced: ["history_minutes", "step_minutes", "time_attribute", "attribution"],
    },
};

const TYPE_ICONS: Record<SourceType, string> = {
    wms: "mdi:layers-outline",
    wmts: "mdi:layers-outline",
    xyz: "mdi:layers-outline",
    rainviewer: "mdi:layers-outline",
    geojson: "mdi:map-marker-multiple-outline",
    geo_location: "mdi:map-marker-multiple-outline",
};

/** How long an address must stay as it is before its server is read. */
const READ_DELAY_MS = 800;

const minutes = (min: number, max: number) => ({ number: { min, max, step: 1, mode: "box", unit_of_measurement: "min" } });
const TEXT = { text: {} };
/** The fields typed into, whose changes wait for typing to pause. */
const TYPED = ["name", "url", "layer", "style", "color", "legend", "attribution", "time_property", "source", "time_attribute"];
const HEADER_SCHEMA = [
    { name: "title", selector: TEXT },
    { name: "icon", selector: { icon: {} } },
];

/** What a server offers, read once per address: its layers, and each layer's styles as they are asked for. */
interface ServerOffer {
    status: "loading" | "ok" | "failed";
    layers: string[];
    xml: string;
    styles: Map<string, string[]>;
}

/**
 * A source as the form shows it: its defaults filled in, and its legend as a switch and an address of its own, as the
 * configuration's one `legend` can be false, an address or left out.
 */
export function sourceData(source: Source): Record<string, unknown> {
    return {
        ...SOURCE_DEFAULTS,
        // A RainViewer API's source without a layer draws the radar, and shows it chosen.
        ...(source.type === "rainviewer" ? { layer: "radar" } : {}),
        ...source,
        show_legend: source.legend !== false,
        legend: typeof source.legend === "string" ? source.legend : "",
    };
}

/**
 * A source from what the form gives, without its defaults and empty fields. Only its type's fields are kept, so a WMS
 * layer doesn't linger in an XYZ source's configuration. A RainViewer API's layer is `radar` or `satellite`, no WMS
 * layer's name, so a layer goes when the type changes to or from it, and its default `radar` isn't written.
 */
export function sourceFromForm(value: Record<string, unknown>, before: Source): Source {
    const type = (value.type as SourceType | undefined) ?? before.type ?? "wms";
    const fields = SOURCE_FIELDS[type];
    const kept = new Set(["name", "icon", ...fields.main, ...fields.advanced]);
    const dropLayer = type !== before.type && (type === "rainviewer" || before.type === "rainviewer");
    const legend = value.show_legend === false ? false : value.legend || undefined;
    const source: Source = { type };
    for (const [key, entry] of Object.entries(value)) {
        if (!kept.has(key) || key === "show_legend" || key === "legend") continue;
        if (entry === undefined || entry === null || entry === "" || SOURCE_DEFAULTS[key] === entry) continue;
        if (key === "layer" && (dropLayer || (type === "rainviewer" && entry === "radar"))) continue;
        source[key] = entry;
    }
    if (legend !== undefined && kept.has("legend")) source.legend = legend;
    return source;
}

/**
 * A source's row in the list: its own name, or else its layer or entities' source, or else its type. The line below
 * names the type and, under a name of its own, the layer too, and is left out when it would only repeat the title.
 */
export function rowText(source: Source, detail: string, typeName: string): { name: string; secondary: string } {
    const own = typeof source.name === "string" ? source.name : "";
    const name = own || detail || typeName;
    return { name, secondary: name === typeName ? "" : [typeName, own ? detail : ""].filter(Boolean).join(" · ") };
}

function withoutDefaults(config: Record<string, unknown>, defaults: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(config).filter(([key, value]) => value !== undefined && value !== null && value !== "" && defaults[key] !== value),
    );
}

/**
 * The card's configuration from what its form gives, without the defaults the form shows. The rows shown for a layout are
 * its default unless set, so they don't follow the card to another layout.
 */
export function cardFromForm(value: Record<string, unknown>, before: Record<string, unknown>): Record<string, unknown> {
    const next = { ...value };
    if (before.map_rows == null && layoutOf(next) !== layoutOf(before)) delete next.map_rows;
    return withoutDefaults(next, cardDefaults(next));
}

function typeOf(source: Source): SourceType | null {
    return source.type && SOURCE_TYPES.includes(source.type) ? source.type : null;
}

export class MapTimelineCardEditor extends LitElement {
    @property({ attribute: false }) public hass?: HomeAssistant;
    @state() private config: Record<string, unknown> = { type: "custom:map-timeline-card", sources: [] };
    /** The source whose fields are open, one at a time. */
    @state() private open?: number;
    @state() private servers = new Map<string, ServerOffer>();
    private readonly typing = new Typing(this, () => this.send());
    private waiting?: { key: string; timer: ReturnType<typeof setTimeout> };

    public disconnectedCallback(): void {
        super.disconnectedCallback();
        // A read waiting for its address to settle isn't started once the editor is gone.
        clearTimeout(this.waiting?.timer);
        this.waiting = undefined;
    }

    public setConfig(config: Record<string, unknown>): void {
        this.config = { ...config };
    }

    protected render(): TemplateResult | typeof nothing {
        if (!this.hass) return nothing;
        const form = (schema: unknown[]) =>
            html`<ha-form
                .hass=${this.hass}
                .data=${{ ...cardDefaults(this.config), ...this.config }}
                .schema=${schema}
                .computeLabel=${this.label}
                .computeHelper=${(entry: { name: string }) => this.helper(entry.name)}
                @value-changed=${this.cardChanged}
            ></ha-form>`;
        return html`
            ${form([layoutField(LAYOUTS, this.text), ...HEADER_SCHEMA])} ${this.sourceList()}
            <div class="editor-helper">${this.text("editor.sources_helper")}</div>
            ${form(this.mapSchema())}
        `;
    }

    private sourceList(): TemplateResult {
        const sources = this.sources();
        const row = (source: Source, index: number): ItemRow => {
            const open = this.open === index;
            const type = typeOf(source);
            const detail =
                typeof source.layer === "string" && type !== "rainviewer"
                    ? source.layer
                    : typeof source.source === "string"
                      ? source.source
                      : "";
            const { name, secondary } = rowText(source, detail, type ? this.text(`editor.type_${type}`) : String(source.type ?? ""));
            return {
                icon: typeof source.icon === "string" && source.icon ? source.icon : type ? TYPE_ICONS[type] : "mdi:help",
                title: name,
                sub: secondary,
                open,
                toggle: () => (this.open = open ? undefined : index),
                tools: editorTools(
                    index,
                    sources.length,
                    { up: this.text("editor.move_up"), down: this.text("editor.move_down"), remove: this.text("editor.remove") },
                    (by) => this.moveSource(index, by),
                    () => {
                        this.open = undefined;
                        this.setSources(sources.filter((_, i) => i !== index));
                    },
                ),
                form: () => this.sourceForm(source, index),
            };
        };
        return editorList(
            sources.map(row),
            { heading: this.text("editor.sources"), none: this.text("editor.sources_none"), add: this.text("editor.add_source") },
            () => {
                this.open = sources.length;
                this.setSources([...sources, { type: "wms" }]);
            },
        );
    }

    private sourceForm(source: Source, index: number): TemplateResult {
        const type = typeOf(source) ?? "wms";
        const offer = this.offer(type, source);
        const data = sourceData({ ...source, type });
        return html`<ha-form
            .hass=${this.hass}
            .data=${data}
            .schema=${this.sourceSchema(type, source, offer)}
            .computeLabel=${this.label}
            .computeHelper=${(entry: { name: string }) => this.sourceHelper(entry.name, type, offer)}
            @value-changed=${(event: CustomEvent<{ value: Record<string, unknown> }>) => {
                event.stopPropagation();
                const sources = this.sources();
                sources[index] = sourceFromForm(event.detail.value, sources[index]);
                this.setSources(sources, typedOnly(event.detail.value, data, TYPED));
            }}
        ></ha-form>`;
    }

    private mapSchema(): Record<string, unknown>[] {
        // Held to a height, the map takes the room there is, and a height in pixels wins over the rows.
        const rows = heightStyle(this.config, "grid") === "" && this.config.map_height == null;
        return [
            { name: "zone", selector: { entity: { domain: "zone" } } },
            dropdown("map_style", MAP_STYLES, this.text),
            { name: "zoom", selector: { number: { min: 0, max: MAX_ZOOM, step: 0.5, mode: "box" } } },
            { name: "region_zoom", selector: { number: { min: 0, max: MAX_ZOOM, step: 0.5, mode: "box" } } },
            ...(rows ? [{ name: "map_rows", selector: { number: { min: MIN_MAP_ROWS, max: MAX_MAP_ROWS, step: 1, mode: "box" } } }] : []),
            { name: "speed", selector: { number: { min: 1, max: 120, step: 1, mode: "box", unit_of_measurement: "min/s" } } },
        ];
    }

    private sourceSchema(type: SourceType, source: Source, offer: ServerOffer | null): Record<string, unknown>[] {
        const fields = SOURCE_FIELDS[type];
        const layer = typeof source.layer === "string" ? source.layer : "";
        const choices = (values: string[]) => ({
            select: { mode: "dropdown", custom_value: true, options: values.map((value) => ({ value, label: value })) },
        });
        const selectors: Record<string, unknown> = {
            url: { text: { type: "url" } },
            layer: offer?.status === "ok" && offer.layers.length ? choices(offer.layers) : TEXT,
            style: offer?.status === "ok" && layer ? choices(this.styles(type, offer, layer)) : TEXT,
            color_scheme: { number: { min: 0, max: 99, step: 1, mode: "box" } },
            history_minutes: minutes(0, 10080),
            opacity: { number: { min: 0.05, max: 1, step: 0.05, mode: "slider" } },
            max_zoom: { number: { min: 0, max: 22, step: 1, mode: "box" } },
            step_minutes: minutes(1, 1440),
            stale_steps: { number: { min: 1, max: 100, step: 1, mode: "box" } },
            delay_minutes: minutes(0, 1440),
            visible_minutes: minutes(1, 10080),
            timeline_marks: { boolean: {} },
            show_legend: { boolean: {} },
            color: TEXT,
            legend: { text: { type: "url" } },
            attribution: TEXT,
            time_property: TEXT,
            source: TEXT,
            time_attribute: TEXT,
        };
        const entry = (name: string) =>
            name === "layer" && type === "rainviewer"
                ? dropdown("layer", RAINVIEWER_LAYERS, this.text)
                : { name, selector: selectors[name] };
        return [
            dropdown("type", SOURCE_TYPES, this.text),
            {
                type: "grid",
                name: "",
                schema: [
                    { name: "name", selector: TEXT },
                    { name: "icon", selector: { icon: {} } },
                ],
            },
            ...fields.main.map(entry),
            {
                type: "expandable",
                name: "advanced",
                title: this.text("editor.advanced"),
                flatten: true,
                schema: fields.advanced.map(entry),
            },
        ];
    }

    /**
     * What a WMS or WMTS source's server offers, read once its address is given, so its layers and styles can be picked
     * from a list. A server that can't be read, such as one that refuses other origins, leaves them to be typed.
     */
    private offer(type: SourceType, source: Source): ServerOffer | null {
        const url = typeof source.url === "string" ? source.url.trim() : "";
        if ((type !== "wms" && type !== "wmts") || !/^https?:\/\/\S+$/.test(url)) return null;
        const key = `${type}|${url}`;
        const known = this.servers.get(key);
        if (known) return known;
        // Read only once the address has stayed as it is for a moment, not at each key typed into it.
        if (this.waiting?.key !== key) {
            clearTimeout(this.waiting?.timer);
            this.waiting = { key, timer: setTimeout(() => this.readServer(type, url, key), READ_DELAY_MS) };
        }
        return null;
    }

    private readServer(type: SourceType, url: string, key: string): void {
        const offer: ServerOffer = { status: "loading", layers: [], xml: "", styles: new Map() };
        this.servers = new Map(this.servers).set(key, offer);
        void fetch(type === "wms" ? capabilitiesUrl(url) : url)
            .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
            .then((xml) => {
                const layers = (type === "wms" ? listWmsLayers(xml) : listWmtsLayers(xml)).sort((a, b) => a.localeCompare(b));
                this.servers = new Map(this.servers).set(key, { ...offer, status: layers.length ? "ok" : "failed", layers, xml });
            })
            .catch(() => {
                this.servers = new Map(this.servers).set(key, { ...offer, status: "failed" });
            });
    }

    private styles(type: SourceType, offer: ServerOffer, layer: string): string[] {
        let styles = offer.styles.get(layer);
        if (!styles) {
            try {
                styles = (type === "wms" ? readCapabilities(offer.xml, layer) : readWmtsCapabilities(offer.xml, layer)).styles.map(
                    (style) => style.name,
                );
            } catch {
                styles = [];
            }
            offer.styles.set(layer, styles);
        }
        return styles;
    }

    private sourceHelper(name: string, type: SourceType, offer: ServerOffer | null): string | undefined {
        if (name === "layer" && offer) {
            if (offer.status === "loading") return this.text("editor.layer_loading");
            if (offer.status === "failed") return this.text("editor.layer_failed");
            return this.text("editor.layer_found").replace("{n}", String(offer.layers.length));
        }
        return this.helper(`${name}_${type}`) ?? this.helper(name);
    }

    private sources(): Source[] {
        return (Array.isArray(this.config.sources) ? this.config.sources : []).map((entry: unknown) =>
            typeof entry === "object" && entry !== null ? (entry as Source) : {},
        );
    }

    private readonly cardChanged = (event: CustomEvent<{ value: Record<string, unknown> }>): void => {
        event.stopPropagation();
        const before = this.config;
        this.config = cardFromForm(event.detail.value, before);
        this.typing.changed(typedOnly(this.config, before, ["title"]));
    };

    private moveSource(index: number, by: number): void {
        const sources = this.sources();
        const target = index + by;
        if (target < 0 || target >= sources.length) return;
        [sources[index], sources[target]] = [sources[target], sources[index]];
        if (this.open !== undefined) this.open = this.open === index ? target : this.open === target ? index : this.open;
        this.setSources(sources);
    }

    private setSources(sources: Source[], typed = false): void {
        this.config = { ...this.config, sources };
        this.typing.changed(typed);
    }

    private send(): void {
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this.config }, bubbles: true, composed: true }));
    }

    private readonly label = (entry: { name: string }): string => this.text(`editor.${entry.name}`);

    private readonly text = (key: string): string =>
        translate(this.hass?.locale?.language ?? this.hass?.language ?? browserLanguage(), key);

    private helper(name: string): string | undefined {
        return helperOf(this.text, name);
    }

    static styles = [editorListStyle, editorHelperStyle];
}

declare global {
    interface HTMLElementTagNameMap {
        "map-timeline-card-editor": MapTimelineCardEditor;
    }
}

// A copy loaded twice, such as one installed by hand beside the Marketplace's, registers only once.
if (!customElements.get("map-timeline-card-editor")) customElements.define("map-timeline-card-editor", MapTimelineCardEditor);
