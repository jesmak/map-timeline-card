/**
 * A dashboard card that shows map layers live, each at its newest frame, or plays them on one timeline from the past
 * into the forecast.
 */
import { LitElement, css, html, nothing, unsafeCSS } from "lit";
import type { PropertyValues, TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";
import { classMap } from "lit/directives/class-map.js";
import maplibreCss from "maplibre-gl/dist/maplibre-gl.css?raw";

import type { GeoJsonData } from "./geojson";
import "./editor";
import { eventOpacity, geoChanged, geoEvents } from "./geolocation";
import type { HomeAssistant } from "./hass";
import { gridRows, heightStyle, rowsHeight, validHeight, validRows, type SizeConfig } from "./list-size";
import { browserLanguage, translate } from "./localize/localize";
import { lookHeader, lookMessage, lookPills, lookScroll, markBar, problem } from "./look";
import { frameKey, TimelineMap, type DrawnFrame, type DrawnPoint, type DrawnShape, type MapView } from "./map";
import { ensureToken, MapError } from "./map-tiles";
import { readThemeColors } from "./map-theme";
import { invalid, isFeatureSource, parseOptions, type CardOptions, type SourceOptions } from "./options";
import { COMPACT_PLAYER_PX, hasHeader, HEADER_PX, minimumRows, naturalHeight, PLAYER_PX } from "./size";
import { advanced, loadSource, readKey, type LoadedSource } from "./sources";
import { clock, frameAt, frameFor, isStale, MIN_STEP, playedWindow, sourcesTimeline, type Timeline } from "./time";
import { watchView, whenNearView } from "./visibility";

/** Replaced at build time with the version in package.json. */
declare const __CARD_VERSION__: string;

/** Home Assistant's own primary colour, for a theme that sets none. */
const DEFAULT_PRIMARY = "#03a9f4";
/** Under this width the card's padding is 12 px. */
const NARROW_PX = 400;
/** How far what is over the map keeps from its edges. */
const MAP_EDGE_PX = 10;
/** How near the timeline's ends, as shares of it, the text for now would run into the times there. */
const AXIS_CLEAR = 0.15;
/** How often the ages on the toggles are redrawn between the sources' own updates. */
const TICK_MS = 30_000;
/** A source that couldn't be read is asked again after this long, whatever its step. */
const RETRY_S = 60;

/** MDI's information-outline, for MapLibre's button, which takes no element of the card's own. */
const INFO_ICON = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M11,9H13V7H11M12,20C7.59,20 4,16.41 4,12C4,7.59 7.59,4 12,4C16.41,4 20,7.59 20,12C20,16.41 16.41,20 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M11,17H13V11H11V17Z'/%3E%3C/svg%3E")`;

console.info(
    `%c  MAP-TIMELINE-CARD \n%c  ${__CARD_VERSION__}    `,
    "color: orange; font-weight: bold; background: black",
    "color: white; font-weight: bold; background: dimgray",
);

const registry = window as unknown as { customCards?: Array<Record<string, unknown>> };
registry.customCards = registry.customCards ?? [];
if (!registry.customCards.some((card) => card.type === "map-timeline-card")) {
    registry.customCards.push({
        type: "map-timeline-card",
        name: translate(browserLanguage(), "card.name"),
        description: translate(browserLanguage(), "card.description"),
        documentationURL: "https://github.com/jesmak/map-timeline-card",
        preview: true,
    });
}

/** A source as the card holds it: what was read, and when its newest frame last changed. */
interface SourceState {
    loaded: LoadedSource | null;
    error: string;
    /** When its newest frame last changed, or when it was first read, in milliseconds. */
    advancedAt: number;
}

type Mode = "live" | "play";

/** What can be moved along the timeline: the ends of the window played, and the time shown. */
type Grip = "start" | "end" | "position";

export class MapTimelineCard extends LitElement {
    @property({ attribute: false }) public hass?: HomeAssistant;
    /** "grid" in a sections view, where the rows set in its layout tab hold the card to a height. */
    @property({ attribute: false }) public layout?: string;

    @state() private options?: CardOptions;
    @state() private sources: SourceState[] = [];
    @state() private enabled: boolean[] = [];
    @state() private mode: Mode = "live";
    @state() private playing = false;
    /** The time shown while playing, in seconds. */
    @state() private at = 0;
    /** The window played as moved with its handles, or null for the default one. */
    @state() private chosen: [number, number] | null = null;
    @state() private narrow = false;
    @state() private legendOpen = false;
    @state() private region = false;
    @state() private mapError: MapError["reason"] | "" = "";
    /** When a source was last read, in milliseconds. */
    @state() private updatedAt = 0;

    private config: SizeConfig = {};
    private resizer?: ResizeObserver;
    private map?: TimelineMap;
    private mapStarting = false;
    /** Whether the card has been in view, or nearly, since it was put on the page. Its map starts only then. */
    private seen = false;
    private stopWaiting?: () => void;
    /** Whether any of the card is in the window. A map playing out of sight stands still until it is back. */
    private inView = true;
    private stopWatching?: () => void;
    private ticker?: ReturnType<typeof setInterval>;
    private player?: ReturnType<typeof setInterval>;
    private theme?: { key: string; colors: Record<string, string> | null };
    private sourcesKey = "";
    /** The next read of each source, by its place, and the sources being read now. Replaced when the sources change. */
    private timers = new Map<number, ReturnType<typeof setTimeout>>();
    private reading = new Set<number>();

    public static getConfigElement(): HTMLElement {
        return document.createElement("map-timeline-card-editor");
    }

    public static getStubConfig(): Record<string, unknown> {
        return { sources: [] };
    }

    public setConfig(config: Record<string, unknown>): void {
        const options = parseOptions(config);
        const own = config as SizeConfig;
        const least = minimumRows(options);
        if (!validRows(own, least)) throw invalid("rows", { min: least });
        if (!validHeight(own, least)) throw invalid("height", { min: rowsHeight(least) });
        this.config = own;
        const previous = this.options;
        this.options = options;
        // Sources read differently are read again from the start. A change to how they are only drawn (a name, an icon, a
        // colour, an opacity) keeps what was read, so typing a name in the editor doesn't reload every source.
        const key = readKey(options.sources);
        if (key !== this.sourcesKey) {
            this.sourcesKey = key;
            this.stopSources();
            // A read still on its way finishes into the set it started in, not this one.
            this.reading = new Set();
            this.map?.clear();
            this.sources = options.sources.map(() => ({ loaded: null, error: "", advancedAt: 0 }));
            this.enabled = options.sources.map(() => true);
            this.goLive();
            if (this.isConnected && this.hass) this.startSources();
        }
        this.styleMap();
        this.map?.setCovered(this.covered());
        if (previous && (previous.zoom !== options.zoom || previous.regionZoom !== options.regionZoom || previous.zone !== options.zone)) {
            this.moveMap();
        }
    }

    public getCardSize(): number {
        if (!this.options) return 1;
        const rows = this.config.grid_options?.rows ?? gridRows(this.config);
        return Math.ceil((typeof rows === "number" ? rowsHeight(rows) : naturalHeight(this.options, undefined)) / 50);
    }

    /** With no rows or height of its own the card has the height its options give it, which the layout tab calls automatic. */
    public getGridOptions(): Record<string, unknown> {
        const rows = gridRows(this.config);
        return {
            columns: this.options?.layout === "compact" ? 12 : "full",
            min_columns: this.options?.layout === "compact" ? 9 : 6,
            min_rows: this.options ? minimumRows(this.options) : 1,
            ...(rows === undefined ? {} : { rows }),
        };
    }

    public connectedCallback(): void {
        super.connectedCallback();
        this.ticker = setInterval(() => {
            // A map style that couldn't be loaded is asked for again.
            this.styleMap();
            this.requestUpdate();
        }, TICK_MS);
        this.resizer = new ResizeObserver(([entry]) => {
            const width = entry?.contentRect.width ?? 0;
            this.narrow = width > 0 && width < NARROW_PX;
        });
        this.resizer.observe(this);
        this.stopWaiting = whenNearView(this, () => {
            this.seen = true;
            this.requestUpdate();
        });
        this.stopWatching = watchView(this, (inView) => (this.inView = inView));
        // A card moved on the page lost its map, and shouldUpdate would wait for a change before drawing it again.
        this.mapError = "";
        this.requestUpdate();
        if (this.hass && this.options) this.startSources();
    }

    public disconnectedCallback(): void {
        super.disconnectedCallback();
        clearInterval(this.ticker);
        this.resizer?.disconnect();
        this.stopWaiting?.();
        this.stopWatching?.();
        this.seen = false;
        this.stopSources();
        this.pause();
        this.map?.destroy();
        this.map = undefined;
    }

    protected shouldUpdate(changed: PropertyValues): boolean {
        const previous = changed.get("hass") as HomeAssistant | undefined;
        if (!previous || changed.size > 1 || !this.hass || !this.options) return true;
        // Home Assistant hands the card every state change in the house; only these are drawn.
        return (
            previous.locale !== this.hass.locale ||
            previous.language !== this.hass.language ||
            previous.themes?.darkMode !== this.hass.themes?.darkMode ||
            previous.themes?.theme !== this.hass.themes?.theme ||
            previous.selectedTheme !== this.hass.selectedTheme ||
            (this.options.sources.some((source) => source.type === "geo_location") && geoChanged(previous.states, this.hass.states))
        );
    }

    protected updated(changed: PropertyValues): void {
        if (changed.has("hass") && this.hass && !changed.get("hass")) this.startSources();
        if (this.hass && this.options?.sources.length && this.seen && !this.map && !this.mapStarting && !this.mapError) {
            void this.startMap();
        }
        if (changed.has("hass")) this.styleMap();
        if (this.legendOpen) markBar(this, this.renderRoot.querySelector<HTMLElement>(".look-scroll"));
        this.draw();
    }

    protected render(): TemplateResult | typeof nothing {
        if (!this.options || !this.hass) return nothing;
        const { layout, title, icon } = this.options;
        const blocked = this.blockedMessage();
        const height = heightStyle(this.config, this.layout) || `height: ${naturalHeight(this.options, this.layout)}px`;
        return html`
            <ha-card class=${classMap({ [layout]: true, narrow: this.narrow })} style=${height}>
                ${
                    hasHeader(this.options)
                        ? html`<div class="look-header header">
                              ${icon ? html`<span class="look-disc"><ha-icon .icon=${icon}></ha-icon></span>` : nothing}
                              <span class="look-title" title=${title}>${title}</span>
                          </div>`
                        : nothing
                }
                <div class="map-wrap">
                    <div class="map" ?inert=${blocked !== null}></div>
                    ${
                        blocked
                            ? html`<div class="map-text blocked">${blocked}</div>`
                            : html`${this.map ? nothing : html`<div class="map-text">${this.text("map.loading")}</div>`} ${this.toggles()}
                              ${this.controls()} ${layout === "compact" ? this.playerPart() : nothing}`
                    }
                </div>
                ${layout === "full" && !blocked ? this.playerPart() : nothing}
            </ha-card>
        `;
    }

    /** What keeps the card from showing anything: no sources, or a map that can't be drawn. */
    private blockedMessage(): TemplateResult | null {
        if (!this.options!.sources.length) return problem("setup", this.text("bar.no_sources"));
        if (!this.mapError) return null;
        return problem(this.mapError === "webgl" ? "missing" : "unavailable", this.text(`map_error.${this.mapError}`));
    }

    /* ---------------- over the map ---------------- */

    private controls(): TemplateResult {
        const legends = this.options!.sources.flatMap((source, i) => {
            const image = this.enabled[i] ? this.sources[i]?.loaded?.legend : null;
            return image ? [{ name: source.name, image }] : [];
        });
        const button = (icon: string, label: string, click: () => void) =>
            html`<button class="round" title=${label} aria-label=${label} @click=${click}><ha-icon icon=${icon}></ha-icon></button>`;
        const legend = this.text("controls.legend");
        return html`<div class="controls">
                ${
                    this.options!.layout === "full"
                        ? html`<div class="plate">
                              ${button("mdi:plus", this.text("controls.zoom_in"), () => this.map?.zoom(1))}
                              ${button("mdi:minus", this.text("controls.zoom_out"), () => this.map?.zoom(-1))}
                          </div>`
                        : nothing
                }
                <div class="plate">
                    ${button(
                        this.region ? "mdi:home-map-marker" : "mdi:map-outline",
                        this.text(this.region ? "controls.local" : "controls.region"),
                        this.toggleView,
                    )}
                </div>
                ${
                    legends.length
                        ? html`<div class="plate">
                              <button
                                  class=${classMap({ round: true, on: this.legendOpen })}
                                  title=${legend}
                                  aria-label=${legend}
                                  aria-pressed=${this.legendOpen ? "true" : "false"}
                                  @click=${() => (this.legendOpen = !this.legendOpen)}
                              >
                                  <ha-icon icon="mdi:palette-outline"></ha-icon>
                              </button>
                          </div>`
                        : nothing
                }
            </div>
            ${
                this.legendOpen && legends.length
                    ? html`<div class="legends">
                          <div class="look-scroll">
                              ${legends.map(
                                  (entry) =>
                                      html`<h4>${entry.name}</h4>
                                          <img src=${entry.image} alt="" />`,
                              )}
                          </div>
                      </div>`
                    : nothing
            }`;
    }

    private toggles(): TemplateResult {
        const { sources } = this.options!;
        const now = Date.now() / 1000;
        return html`<div class="toggles look-pills">
            ${sources.map((source, i) => {
                const on = this.enabled[i];
                const { note, title, warn } = this.sourceNote(i, now);
                return html`<button
                    class=${classMap({ "look-pill": true, toggle: true, on, warn })}
                    title=${title || source.name}
                    aria-pressed=${on ? "true" : "false"}
                    @click=${() => this.toggleSource(i)}
                >
                    <ha-icon icon=${warn ? "mdi:alert-outline" : source.icon || "mdi:layers-outline"}></ha-icon
                    ><span class="name">${source.name}</span>${note ? html`<span class="age">${note}</span>` : nothing}
                </button>`;
            })}
        </div>`;
    }

    /** What a source's toggle says after its name: how old its newest picture is, or that something is wrong with it. */
    private sourceNote(i: number, now: number): { note: string; title: string; warn: boolean } {
        const source = this.options!.sources[i];
        const { error, loaded, advancedAt } = this.sources[i];
        const say = (note: string, title = "", warn = false) => ({ note, title, warn });
        if (!this.enabled[i]) return say("");
        // A source that can't be read says so while playing too; its age and its loading are for live only.
        if (error) return say(this.text("chip.failed"), this.text("chip.error", { reason: error }), true);
        if (this.mode !== "live") return say("");
        if (isFeatureSource(source.type)) {
            // Features have no frames to fall behind on, so only how old the newest is is shown.
            if (source.type === "geojson" && !loaded) return say(this.text("chip.loading"));
            const times = this.featureTimes(i);
            return say(times.length ? this.age(now - Math.max(...times)) : "");
        }
        if (loaded?.kind !== "images") return say(this.text("chip.loading"));
        const newest = frameAt(loaded.frames, now);
        if (newest === null) return say(this.text("chip.only_ahead"));
        const stale = isStale(advancedAt / 1000, now, source.staleSteps, loaded.step);
        return say(this.age(now - newest), stale ? this.text("chip.stale", { age: this.age(now - advancedAt / 1000) }) : "", stale);
    }

    /* ---------------- the player ---------------- */

    private playerPart(): TemplateResult {
        const timeline = this.timeline();
        const now = Date.now() / 1000;
        const live = this.mode === "live";
        const label = this.text(this.playing ? "controls.pause" : "controls.play");
        const play = html`<button
            class="round play"
            title=${label}
            aria-label=${label}
            ?disabled=${!timeline}
            @click=${() => (this.playing ? this.pause() : live ? this.startPlaying() : this.play())}
        >
            <ha-icon icon=${this.playing ? "mdi:pause" : "mdi:play"}></ha-icon>
        </button>`;
        const time = html`<span class="time">${this.clock(live ? now : this.at)}</span>`;
        const back = html`<button
            class=${classMap({ "look-pill": true, live: true, on: live })}
            title=${live ? nothing : this.text("controls.back_live")}
            aria-pressed=${live ? "true" : "false"}
            @click=${this.goLive}
        >
            ${this.text("bar.live")}
        </button>`;
        if (this.options!.layout === "compact") {
            return html`<div class="player line">${play}${time}${this.track(timeline, now)}${back}</div>`;
        }
        return html`<div class="player">
            <div class="line">${play}${time}<span class="relative">${this.relative(now)}</span>${back}</div>
            ${this.track(timeline, now)} ${this.axis(timeline, now)}
        </div>`;
    }

    /** Live, when the sources were last read. Playing, how far from now the time shown is. */
    private relative(now: number): string {
        if (this.mode === "live") return this.updatedAt ? this.text("bar.updated", { time: this.clock(this.updatedAt / 1000) }) : "";
        const minutes = Math.round((this.at - now) / 60);
        if (minutes === 0) return this.text("bar.now");
        return minutes > 0 ? this.text("bar.ahead", { n: minutes }) : this.text("bar.ago", { n: -minutes });
    }

    /** The timeline, its place held empty until a source has been read. */
    private track(timeline: Timeline | null, now: number): TemplateResult {
        if (!timeline) return html`<div class="track"><div class="rail"></div></div>`;
        const at = scale(timeline);
        const [first, last] = ends(timeline);
        const [start, end] = this.window(timeline);
        const shown = Math.min(Math.max(this.mode === "live" ? now : this.at, first), last);
        const turn = Math.min(Math.max(now, start), end);
        const grip = (which: Grip, time: number) =>
            html`<span
                class=${which === "position" ? "knob" : "handle"}
                data-grip=${which}
                style="left:${at(time)}"
                role="slider"
                tabindex="0"
                aria-label=${this.text(`bar.${which}`)}
                aria-valuemin=${which === "position" ? start : first}
                aria-valuemax=${which === "position" ? end : last}
                aria-valuenow=${Math.round(time)}
                aria-valuetext=${this.clock(time)}
                @keydown=${(event: KeyboardEvent) => this.press(event, which)}
            ></span>`;
        return html`<div class="track" @pointerdown=${this.grab}>
            <div class="rail"></div>
            <div class="chosen" style="left:${at(start)};width:calc(${at(turn)} - ${at(start)})"></div>
            <div class="chosen ahead" style="left:${at(turn)};width:calc(${at(end)} - ${at(turn)})"></div>
            ${now > first && now < last ? html`<span class="now-tick" style="left:${at(now)}"></span>` : nothing}
            ${this.options!.sources.flatMap((source, i) =>
                this.enabled[i] && isFeatureSource(source.type) && source.timelineMarks
                    ? this.featureTimes(i)
                          .filter((time) => time >= first && time <= last)
                          .map((time) => html`<span class="mark" style="left:${at(time)};${colorStyle(source.color)}"></span>`)
                    : [],
            )}
            ${grip("start", start)} ${grip("end", end)} ${grip("position", shown)}
        </div>`;
    }

    private axis(timeline: Timeline | null, now: number): TemplateResult {
        if (!timeline) return html`<div class="axis"></div>`;
        const [first, last] = ends(timeline);
        const share = (now - first) / Math.max(1, last - first);
        return html`<div class="axis">
            <span>${this.clock(first)}</span>
            ${
                share > AXIS_CLEAR && share < 1 - AXIS_CLEAR
                    ? html`<span class="now" style="left:${scale(timeline)(now)}">${this.text("bar.now")}</span>`
                    : nothing
            }
            <span>${this.clock(last)}</span>
        </div>`;
    }

    /* ---------------- live and playing ---------------- */

    private startPlaying = (): void => {
        const timeline = this.timeline();
        if (!timeline) return;
        this.at = this.window(timeline)[0];
        this.mode = "play";
        this.play();
    };

    /** The window played: live, always the default one. */
    private window(timeline: Timeline): [number, number] {
        return playedWindow(timeline, Date.now() / 1000, this.mode === "live" ? null : this.chosen);
    }

    private play(): void {
        clearInterval(this.player);
        this.playing = true;
        const timeline = this.timeline();
        if (!timeline) return;
        // A step of the timeline takes as long as the speed gives it: at 10 minutes a second, a five minute step half a second.
        const ms = (timeline.step / (this.options!.speed * 60)) * 1000;
        this.player = setInterval(() => {
            if (!this.inView) return;
            const current = this.timeline();
            if (!current) return;
            const [start, end] = this.window(current);
            this.at = current.times.find((time) => time > this.at && time >= start && time <= end) ?? start;
        }, ms);
    }

    private pause(): void {
        clearInterval(this.player);
        this.player = undefined;
        this.playing = false;
    }

    private goLive = (): void => {
        this.pause();
        this.mode = "live";
        this.chosen = null;
    };

    /** The timeline over the sources that are on and have been read. */
    private timeline(): Timeline | null {
        const images = this.sources.flatMap((source, i) => (this.enabled[i] && source.loaded?.kind === "images" ? [source.loaded] : []));
        const features = this.options!.sources.flatMap((source, i) =>
            this.enabled[i] && timed(source)
                ? [{ history: source.historyMinutes * 60, step: source.stepMinutes * 60, times: this.featureTimes(i) }]
                : [],
        );
        return sourcesTimeline(images, features, Date.now() / 1000);
    }

    /** Puts on the map what the card shows now: each source's newest frame live, or its frame at the time played. */
    private draw(): void {
        if (!this.map || !this.options) return;
        const now = Date.now() / 1000;
        const time = this.mode === "live" ? now : this.at;
        const timeline = this.mode === "play" ? this.timeline() : null;
        const next = timeline?.times.find((candidate) => candidate > this.at && candidate <= this.window(timeline)[1]);
        const frames: DrawnFrame[] = [];
        const ahead: DrawnFrame[] = [];
        this.sources.forEach((source, i) => {
            const loaded = source.loaded;
            if (!this.enabled[i] || loaded?.kind !== "images") return;
            const frame = frameFor(loaded.frames, time, now);
            const options = this.options!.sources[i];
            const drawn = (at: number): DrawnFrame => ({
                key: frameKey(i, at),
                source: i,
                url: loaded.url(at),
                opacity: options.opacity,
                maxZoom: options.maxZoom ?? loaded.maxZoom,
            });
            if (frame !== null) frames.push(drawn(frame));
            const coming = next === undefined ? null : frameFor(loaded.frames, next, now);
            if (coming !== null && coming !== frame) ahead.push(drawn(coming));
        });
        this.map.show(frames, ahead);

        const points: DrawnPoint[] = [];
        const shapes: DrawnShape[] = [];
        const live = this.mode === "live";
        let primary = "";
        this.options.sources.forEach((source, i) => {
            if (!this.enabled[i] || !isFeatureSource(source.type)) return;
            const visibleFor = source.visibleMinutes * 60;
            const features = this.features(i);
            // Points and shapes are drawn by MapLibre, which can't read a CSS variable, so the theme's primary colour is
            // looked up for those that have no colour of their own.
            const colorOf = (own: string) => own || source.color || (primary ||= this.primaryColor());
            for (const event of features.points) {
                const opacity = eventOpacity(event, time, visibleFor, live, timed(source));
                if (opacity > 0) {
                    points.push({
                        key: `${i}:${event.key}`,
                        position: event.position,
                        icon: source.icon,
                        color: colorOf(event.color),
                        opacity,
                    });
                }
            }
            // A shape doesn't fade, as one half faded would look half over.
            for (const shape of features.shapes) {
                if (eventOpacity(shape, time, visibleFor, live, timed(source)) > 0)
                    shapes.push({ feature: shape.feature, color: colorOf("") });
            }
        });
        this.map.setPoints(points);
        this.map.setShapes(shapes);

        this.map.setAttribution(
            this.options.sources.flatMap((source, i) => {
                const credit = !this.enabled[i]
                    ? ""
                    : source.type === "geo_location"
                      ? source.attribution
                      : this.sources[i]?.loaded?.attribution;
                return credit ? [escapeHtml(credit)] : [];
            }),
        );
    }

    private primaryColor(): string {
        return getComputedStyle(this).getPropertyValue("--primary-color").trim() || DEFAULT_PRIMARY;
    }

    /** A feature source's points and shapes: a geo_location source's entities as they are in Home Assistant now, a GeoJSON source's as last read. */
    private features(i: number): GeoJsonData {
        const source = this.options!.sources[i];
        if (source.type === "geo_location") {
            return { points: this.hass ? geoEvents(this.hass.states, source.entitySource, source.timeAttribute) : [], shapes: [] };
        }
        const loaded = this.sources[i]?.loaded;
        return loaded?.kind === "features" ? loaded.data : { points: [], shapes: [] };
    }

    /** The times of a feature source's points and shapes, those that have one. */
    private featureTimes(i: number): number[] {
        const { points, shapes } = this.features(i);
        return [...points, ...shapes].flatMap((feature) => (feature.time === null ? [] : [feature.time]));
    }

    private toggleSource(i: number): void {
        this.enabled = this.enabled.map((on, j) => (j === i ? !on : on));
        if (this.mode === "play" && !this.timeline()) this.goLive();
        else if (this.playing) this.play();
    }

    /* ---------------- moving along the timeline ---------------- */

    /** Moves the time shown or an end of the window to `time`. From live, playing starts paused there. */
    private moveTo(which: Grip, time: number, timeline: Timeline): void {
        const { times } = timeline;
        let [start, end] = this.window(timeline);
        if (which === "start") start = Math.min(time, previousOf(times, end));
        else if (which === "end") end = Math.max(time, nextOf(times, start));
        this.mode = "play";
        if (which !== "position") this.chosen = [start, end];
        // The map shows the frame at the handle being moved, so the window's start shows what the map looked like then.
        this.at = which === "start" ? start : which === "end" ? end : Math.min(Math.max(time, start), end);
    }

    private press(event: KeyboardEvent, which: Grip): void {
        const timeline = this.timeline();
        if (!timeline) return;
        const { times } = timeline;
        const [first, last] = ends(timeline);
        const [start, end] = this.window(timeline);
        const from = which === "start" ? start : which === "end" ? end : this.mode === "live" ? Date.now() / 1000 : this.at;
        const targets: Record<string, number> = {
            ArrowLeft: previousOf(times, from),
            ArrowDown: previousOf(times, from),
            ArrowRight: nextOf(times, from),
            ArrowUp: nextOf(times, from),
            Home: first,
            End: last,
        };
        const target = targets[event.key];
        if (target === undefined) return;
        event.preventDefault();
        this.pause();
        this.moveTo(which, target, timeline);
    }

    private grab = (event: PointerEvent): void => {
        const track = event.currentTarget as HTMLElement;
        if (!this.timeline()) return;
        const which = ((event.target as HTMLElement).closest<HTMLElement>(".handle")?.dataset.grip ?? "position") as Grip;
        const wasPlaying = this.playing;
        this.pause();
        track.setPointerCapture(event.pointerId);
        const move = (x: number) => {
            const timeline = this.timeline();
            if (!timeline) return;
            const { times } = timeline;
            const [first, last] = ends(timeline);
            const box = track.getBoundingClientRect();
            const target = first + Math.min(Math.max((x - box.left) / box.width, 0), 1) * (last - first);
            const nearest = times.reduce((best, time) => (Math.abs(time - target) < Math.abs(best - target) ? time : best));
            this.moveTo(which, nearest, timeline);
        };
        move(event.clientX);
        const onMove = (moved: PointerEvent) => move(moved.clientX);
        track.addEventListener("pointermove", onMove);
        // Lost when the pointer is lifted and when the browser cancels the drag for a gesture of its own alike.
        track.addEventListener(
            "lostpointercapture",
            () => {
                track.removeEventListener("pointermove", onMove);
                if (wasPlaying && which !== "position") this.play();
            },
            { once: true },
        );
    };

    /* ---------------- sources ---------------- */

    /**
     * Reads every source that has no read due and none on its way. The card is taken off the page and put back when its
     * dashboard is edited or another view is shown, and its sources stop meanwhile, so they are read again at once.
     */
    private startSources(): void {
        this.sources.forEach((_source, i) => {
            // A geo_location source is Home Assistant's own state, which comes with every update of the card.
            if (this.options!.sources[i].type === "geo_location") return;
            if (!this.timers.has(i) && !this.reading.has(i)) void this.readSource(i);
        });
    }

    private stopSources(): void {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
    }

    private async readSource(i: number): Promise<void> {
        const options = this.options!.sources[i];
        const key = this.sourcesKey;
        const reading = this.reading;
        reading.add(i);
        let next = RETRY_S;
        try {
            const loaded = await loadSource(options, Date.now() / 1000);
            if (key !== this.sourcesKey) return;
            const step = this.timeline()?.step;
            const moved = advanced(this.sources[i].loaded, loaded);
            this.sources = this.sources.map((source, j) =>
                j === i ? { ...source, loaded, error: "", advancedAt: moved ? Date.now() : source.advancedAt } : source,
            );
            this.updatedAt = Date.now();
            next = Math.max(MIN_STEP, loaded.step);
            // A source read for the first time can change the timeline's step, and the speed is kept in source time.
            if (this.playing && this.timeline()?.step !== step) this.play();
        } catch (error) {
            if (key !== this.sourcesKey) return;
            const reason = error instanceof Error ? error.message : String(error);
            console.warn(`map-timeline-card: ${options.name} couldn't be read:`, reason);
            this.sources = this.sources.map((source, j) => (j === i ? { ...source, error: reason } : source));
        } finally {
            reading.delete(i);
        }
        if (!this.isConnected) return;
        this.timers.set(
            i,
            setTimeout(() => {
                this.timers.delete(i);
                void this.readSource(i);
            }, next * 1000),
        );
    }

    /* ---------------- the map ---------------- */

    private async startMap(): Promise<void> {
        this.mapStarting = true;
        const map = new TimelineMap(
            this.renderRoot.querySelector<HTMLElement>(".map")!,
            this.options!.mapStyle,
            this.dark(),
            this.themeColors(),
            {
                "CooperativeGesturesHandler.WindowsHelpText": this.text("gestures.windows"),
                "CooperativeGesturesHandler.MacHelpText": this.text("gestures.mac"),
                "CooperativeGesturesHandler.MobileHelpText": this.text("gestures.mobile"),
                "AttributionControl.ToggleAttribution": this.text("controls.attribution"),
            },
            this.view(),
            this.covered(),
        );
        try {
            await ensureToken(this.hass!);
            await map.init();
            if (!this.isConnected) {
                map.destroy();
                return;
            }
            this.map = map;
            this.mapError = "";
            this.requestUpdate();
        } catch (error) {
            map.destroy();
            this.mapError = error instanceof MapError ? error.reason : "style";
            // The player goes with the map.
            this.pause();
            console.error("map-timeline-card:", error);
        } finally {
            this.mapStarting = false;
        }
    }

    private styleMap(): void {
        void this.map?.setStyle(this.options!.mapStyle, this.dark(), this.themeColors());
    }

    private covered(): number {
        return this.options!.layout === "compact" ? COMPACT_PLAYER_PX : 0;
    }

    private toggleView = (): void => {
        this.region = !this.region;
        this.moveMap();
    };

    private moveMap(): void {
        this.map?.jumpTo(this.view(), this.home());
    }

    private view(): MapView {
        return { center: this.home(), zoom: this.region ? this.options!.regionZoom : this.options!.zoom };
    }

    /** The zone's centre, or Home Assistant's home, as [longitude, latitude]. */
    private home(): [number, number] {
        const zone = this.options?.zone ? this.hass?.states[this.options.zone]?.attributes : undefined;
        const latitude = typeof zone?.latitude === "number" ? zone.latitude : this.hass?.config?.latitude;
        const longitude = typeof zone?.longitude === "number" ? zone.longitude : this.hass?.config?.longitude;
        return typeof latitude === "number" && typeof longitude === "number" ? [longitude, latitude] : [0, 0];
    }

    /** Read inside the card's shadow root: a probe in the card's own light DOM isn't rendered, so the browser computes nothing for it. */
    private themeColors(): Record<string, string> | null {
        const theme = `${this.hass?.themes?.theme}|${this.hass?.selectedTheme?.theme}|${this.dark()}`;
        if (theme === this.theme?.key) return this.theme.colors;
        const card = this.renderRoot?.querySelector?.("ha-card");
        if (!(card instanceof HTMLElement)) return null;
        this.theme = { key: theme, colors: readThemeColors(card) };
        return this.theme.colors;
    }

    private dark(): boolean {
        return this.hass?.themes?.darkMode === true;
    }

    /* ---------------- texts ---------------- */

    private text(key: string, values: Record<string, string | number> = {}): string {
        const language = this.hass?.locale?.language ?? this.hass?.language ?? browserLanguage();
        return translate(language, key).replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));
    }

    private clock(seconds: number): string {
        const language = this.hass?.locale?.language ?? this.hass?.language ?? browserLanguage();
        const timeZone = this.hass?.locale?.time_zone === "server" ? this.hass.config?.time_zone : undefined;
        return clock(seconds, language, timeZone);
    }

    private age(seconds: number): string {
        const minutes = Math.max(0, Math.round(seconds / 60));
        if (minutes < 60) return this.text("age.minutes", { n: minutes });
        const [h, m] = [Math.floor(minutes / 60), minutes % 60];
        return m ? this.text("age.hours_minutes", { h, m }) : this.text("age.hours", { h });
    }

    static styles = [
        unsafeCSS(maplibreCss),
        lookHeader,
        lookPills,
        lookScroll,
        lookMessage,
        css`
            :host {
                display: block;
                height: 100%;
            }
            ha-card {
                /* ha-card's own transition covers every property, so every change in the card's size would animate. */
                transition: none;
                position: relative;
                overflow: hidden;
                box-sizing: border-box;
                display: flex;
                flex-direction: column;
                --look-pad: 16px;
                --plate: color-mix(in srgb, var(--card-background-color, #fff) 85%, transparent);
                --tint: color-mix(in srgb, var(--secondary-text-color) 12%, transparent);
                --line: var(--state-icon-color, var(--secondary-text-color));
            }
            ha-card.narrow {
                --look-pad: 12px;
            }
            .header {
                box-sizing: border-box;
                height: ${HEADER_PX}px;
                padding: 16px var(--look-pad) 12px;
            }
            .map-wrap {
                position: relative;
                flex: 1 1 0;
                min-height: 0;
                overflow: hidden;
            }
            .map {
                position: absolute;
                inset: 0;
            }
            .map-text {
                position: absolute;
                inset: 0;
                display: grid;
                place-items: center;
                padding: 16px;
                text-align: center;
                font-size: 13px;
                color: var(--secondary-text-color);
                background: var(--card-background-color);
            }
            /* Over a map drawn before its sources were removed, MapLibre's own controls included. */
            .map-text.blocked {
                z-index: 3;
            }
            .home-marker {
                color: var(--primary-text-color);
                --mdc-icon-size: 22px;
                filter: drop-shadow(0 0 2px var(--card-background-color, #000));
            }

            /* over the map */
            .toggles {
                position: absolute;
                top: ${MAP_EDGE_PX}px;
                left: ${MAP_EDGE_PX}px;
                /* Clear of the buttons at the map's right. */
                max-width: calc(100% - 62px);
                max-height: calc(100% - ${2 * MAP_EDGE_PX}px);
                overflow-y: auto;
                scrollbar-width: none;
                /* A focused toggle's outline isn't cut where this scrolls. */
                margin: -3px;
                padding: 3px;
                /* The map is dragged through the gaps. */
                pointer-events: none;
            }
            .compact .toggles {
                max-height: calc(100% - ${COMPACT_PLAYER_PX + 2 * MAP_EDGE_PX}px);
            }
            .toggle {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                max-width: 100%;
                padding-inline-start: 7px;
                background: var(--plate);
                pointer-events: auto;
                --mdc-icon-size: 16px;
            }
            .toggle.on {
                background: color-mix(in srgb, var(--primary-color) 12%, var(--plate));
            }
            /* Without a line of text inside it, so the icon is centred whatever line height a frontend gives ha-icon. */
            .toggle ha-icon,
            .round ha-icon {
                flex: none;
                display: flex;
                line-height: 0;
            }
            .toggle .name {
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .toggle .age {
                flex: none;
                font-size: 11px;
                color: var(--secondary-text-color);
            }
            .toggle.warn :is(ha-icon, .age) {
                color: var(--warning-color, #ffa600);
            }
            .controls {
                position: absolute;
                top: ${MAP_EDGE_PX}px;
                right: ${MAP_EDGE_PX}px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .plate {
                border-radius: 16px;
                background: var(--plate);
            }
            .round {
                flex: none;
                display: grid;
                place-items: center;
                box-sizing: border-box;
                width: 32px;
                height: 32px;
                padding: 0;
                border: 0;
                border-radius: 50%;
                background: none;
                color: var(--secondary-text-color);
                line-height: 0;
                cursor: pointer;
                --mdc-icon-size: 20px;
            }
            .round.on {
                color: var(--primary-color);
            }
            .round:disabled {
                cursor: default;
                opacity: 0.35;
            }
            .legends {
                position: absolute;
                z-index: 3;
                left: ${MAP_EDGE_PX}px;
                bottom: ${MAP_EDGE_PX}px;
                box-sizing: border-box;
                max-width: calc(100% - 62px);
                max-height: calc(100% - ${2 * MAP_EDGE_PX}px);
                display: flex;
                flex-direction: column;
                --look-pad: 12px;
                padding: 8px var(--look-pad);
                border-radius: 8px;
                /* Servers draw their legends for a white page, so the scrollbar's colour is for one too. */
                background: #fff;
                color: #212121;
                --secondary-text-color: #616161;
                font-size: 12px;
            }
            .compact .legends {
                bottom: ${COMPACT_PLAYER_PX + MAP_EDGE_PX}px;
                max-height: calc(100% - ${COMPACT_PLAYER_PX + 2 * MAP_EDGE_PX}px);
            }
            .legends .look-scroll {
                min-height: 0;
            }
            .legends h4 {
                margin: 6px 0 4px;
                font-weight: 500;
            }
            .legends h4:first-child {
                margin-top: 0;
            }
            .legends img {
                display: block;
                max-width: 100%;
            }
            /* MapLibre's button for the sources is white whatever the theme, so it is drawn as the card's own. */
            .maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib.maplibregl-compact {
                min-height: 32px;
                margin: 0 ${MAP_EDGE_PX}px ${MAP_EDGE_PX}px;
                padding: 7px 38px 7px 12px;
                box-sizing: border-box;
                border-radius: 16px;
                font: 11px/18px var(--ha-font-family-body, Roboto, sans-serif);
                color: var(--secondary-text-color);
                background: var(--plate);
            }
            .compact .maplibregl-ctrl-bottom-right {
                bottom: ${COMPACT_PLAYER_PX}px;
            }
            .maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib.maplibregl-compact:not(.maplibregl-compact-show) {
                width: 32px;
                padding: 0;
            }
            .maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib.maplibregl-compact-show {
                background: var(--card-background-color);
            }
            .maplibregl-ctrl-attrib a {
                color: inherit;
            }
            .maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib .maplibregl-ctrl-attrib-button,
            .maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib.maplibregl-compact-show .maplibregl-ctrl-attrib-button {
                width: 32px;
                height: 32px;
                border-radius: 50%;
                background: none;
            }
            .maplibregl-ctrl-attrib-button::before {
                content: "";
                position: absolute;
                inset: 6px;
                background: var(--secondary-text-color);
                mask: ${unsafeCSS(INFO_ICON)} center / 20px no-repeat;
            }

            /* the player */
            .player {
                flex: none;
                box-sizing: border-box;
            }
            .full .player {
                height: ${PLAYER_PX}px;
                padding: 6px var(--look-pad) 7px;
            }
            .compact .player {
                position: absolute;
                left: ${MAP_EDGE_PX}px;
                right: ${MAP_EDGE_PX}px;
                bottom: ${MAP_EDGE_PX}px;
                height: ${COMPACT_PLAYER_PX - MAP_EDGE_PX}px;
                padding: 0 8px 0 4px;
                border-radius: 20px;
                background: var(--plate);
            }
            .line {
                display: flex;
                align-items: center;
                gap: 8px;
                min-width: 0;
            }
            /* The button's icon starts where the timeline does. */
            .full .line {
                margin-inline-start: -6px;
            }
            .time {
                flex: none;
                font-size: 16px;
                line-height: 24px;
                white-space: nowrap;
                font-variant-numeric: tabular-nums;
                color: var(--primary-text-color);
            }
            .compact .time {
                font-size: 13px;
            }
            .relative {
                flex: 1 1 0;
                min-width: 0;
                font-size: 12px;
                line-height: 18px;
                color: var(--secondary-text-color);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .live {
                flex: none;
            }
            .live.on {
                cursor: default;
            }
            .track {
                position: relative;
                height: 32px;
                /* A swipe up or down over it still scrolls the page. */
                touch-action: pan-y;
                user-select: none;
                cursor: pointer;
            }
            .compact .track {
                flex: 1 1 0;
                min-width: 0;
                margin: 0 6px;
            }
            .rail,
            .chosen {
                position: absolute;
                top: 14px;
                height: 4px;
                border-radius: 2px;
            }
            .rail {
                inset-inline: 0;
                background: color-mix(in srgb, var(--secondary-text-color) 24%, transparent);
            }
            .chosen {
                background: var(--line);
            }
            /* Striped rather than in a colour of its own, as a theme's accent can be its primary colour too. */
            .chosen.ahead {
                background: repeating-linear-gradient(90deg, var(--line) 0 5px, transparent 5px 9px);
            }
            .now-tick {
                position: absolute;
                top: 9px;
                width: 2px;
                height: 14px;
                margin-left: -1px;
                background: var(--primary-text-color);
            }
            .mark {
                position: absolute;
                top: 2px;
                width: 3px;
                height: 6px;
                margin-left: -1.5px;
                border-radius: 1px;
                background: var(--point-color, var(--primary-color));
            }
            .handle {
                position: absolute;
                top: 8px;
                width: 6px;
                height: 16px;
                margin-left: -3px;
                border-radius: 3px;
                background: var(--line);
                cursor: ew-resize;
            }
            /* Wide enough for a finger. */
            .handle::before {
                content: "";
                position: absolute;
                inset: -8px -10px;
            }
            .knob {
                position: absolute;
                top: 9px;
                width: 14px;
                height: 14px;
                margin-left: -7px;
                border-radius: 50%;
                background: var(--primary-color);
                box-shadow: 0 0 3px rgb(0 0 0 / 50%);
                pointer-events: none;
            }
            .axis {
                container-type: inline-size;
                position: relative;
                display: flex;
                justify-content: space-between;
                height: 15px;
                font-size: 10.5px;
                line-height: 15px;
                color: var(--secondary-text-color);
            }
            .axis .now {
                position: absolute;
                transform: translateX(-50%);
            }
            /* Narrower than this, it can run into the times at the ends. */
            @container (max-width: 260px) {
                .axis .now {
                    display: none;
                }
            }
            :is(.round, .handle, .knob):focus-visible {
                outline: 2px solid var(--primary-color);
                outline-offset: 1px;
            }
            @media (hover: hover) {
                .round:not(.on, :disabled):hover {
                    color: var(--primary-text-color);
                }
                .round:not(:disabled):hover {
                    background: var(--tint);
                }
                .handle:hover {
                    background: var(--primary-text-color);
                }
                .maplibregl-ctrl-attrib-button:hover::before {
                    background: var(--primary-text-color);
                }
            }
        `,
    ];
}

function ends({ times }: Timeline): [number, number] {
    return [times[0], times[times.length - 1]];
}

/** Where a time is along the timeline, as a share of its width. */
function scale(timeline: Timeline): (time: number) => string {
    const [first, last] = ends(timeline);
    return (time) => `${(Math.min(Math.max((time - first) / Math.max(1, last - first), 0), 1) * 100).toFixed(3)}%`;
}

function previousOf(times: number[], time: number): number {
    return [...times].reverse().find((candidate) => candidate < time) ?? time;
}

function nextOf(times: number[], time: number): number {
    return times.find((candidate) => candidate > time) ?? time;
}

/** Whether a feature source's features have times: a geo_location entity's from its attribute, a GeoJSON feature's from its property. */
function timed(source: SourceOptions): boolean {
    return source.type === "geo_location" || (source.type === "geojson" && source.timeProperty !== "");
}

/** A colour of the user's own, or the theme's primary colour through the stylesheet. */
function colorStyle(color: string): string {
    return color ? `--point-color:${color}` : "";
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

// A copy loaded twice, such as one installed by hand beside the Marketplace's, registers only once.
if (!customElements.get("map-timeline-card")) customElements.define("map-timeline-card", MapTimelineCard);
