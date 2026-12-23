import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DrawnFrame, TimelineMap } from "../src/map";

/**
 * A stand-in for MapLibre's map, for how it treats a raster layer's tiles: a source is used while its layer isn't
 * visibility none, an unused source's tiles are dropped and it is called loaded, and which sources are used is only
 * worked out again when the map renders.
 */
class FakeMap {
    static last: FakeMap;
    readonly layers: { id: string; source: string; visibility: string; opacity: number }[] = [];
    readonly sources = new Map<string, { used: boolean; loaded: boolean }>();
    private readonly handlers = new Map<string, ((event?: unknown) => void)[]>();
    /** How many styles it was given to draw after its first. */
    styles = 0;
    readonly touchZoomRotate = { disableRotation: () => {} };
    readonly keyboard = { disableRotation: () => {} };

    constructor() {
        FakeMap.last = this;
        setTimeout(() => this.fire("style.load"));
    }

    on(event: string, handler: (event?: unknown) => void): void {
        this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }

    fire(event: string, detail?: unknown): void {
        for (const handler of this.handlers.get(event) ?? []) handler(detail);
    }

    setStyle(): void {
        this.styles += 1;
    }

    render(): void {
        for (const layer of this.layers) {
            const source = this.sources.get(layer.source)!;
            source.used = layer.visibility !== "none";
            if (!source.used) source.loaded = false;
        }
        this.fire("render");
    }

    /** Its tiles come in, as they do only for a used source. */
    finish(id: string): void {
        const source = this.sources.get(id)!;
        if (source.used) source.loaded = true;
    }

    layer(id: string) {
        return this.layers.find((layer) => layer.id === id);
    }

    addSource(id: string): void {
        this.sources.set(id, { used: false, loaded: false });
    }

    addLayer(spec: { id: string; type: string; source?: string; layout?: { visibility?: string } }): void {
        if (spec.type !== "raster") return;
        this.layers.push({ id: spec.id, source: spec.source!, visibility: spec.layout?.visibility ?? "visible", opacity: 0 });
    }

    getLayer(id: string) {
        return this.layer(id);
    }

    getSource(id: string) {
        return this.sources.get(id) ?? (id === "points" || id.startsWith("shape") ? {} : undefined);
    }

    getStyle() {
        return { layers: this.layers.map(({ id }) => ({ id })) };
    }

    isSourceLoaded(id: string): boolean {
        const source = this.sources.get(id)!;
        return !source.used || source.loaded;
    }

    setLayoutProperty(id: string, name: string, value: string): void {
        if (name === "visibility") this.layer(id)!.visibility = value;
    }

    setPaintProperty(id: string, name: string, value: number): void {
        if (name === "raster-opacity") this.layer(id)!.opacity = value;
    }

    setPadding(): void {}
    hasImage(): boolean {
        return true;
    }
    addImage(): void {}
    resize(): void {}
    remove(): void {}
}

vi.mock("maplibre-gl", () => ({
    Map: FakeMap,
    Marker: class {
        setLngLat() {
            return this;
        }
        addTo() {
            return this;
        }
    },
    AttributionControl: class {},
    setWorkerUrl: () => {},
}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?raw", () => ({ default: "" }));
const tiles = vi.hoisted(() => ({
    loadStyle: vi.fn(async () => ({ version: 8, sources: {}, layers: [] })),
    refreshToken: vi.fn(async () => {}),
}));
vi.mock("../src/map-tiles", () => ({
    ...tiles,
    MapError: class extends Error {},
    onTokenChange: () => () => {},
    transformRequest: (url: string) => ({ url }),
}));

const { TimelineMap: Timeline } = await import("../src/map");

const frame = (time: number): DrawnFrame => ({
    key: `s0-${time}`,
    source: 0,
    url: `https://tiles.example.com/${time}/{z}/{x}/{y}.png`,
    opacity: 0.8,
    maxZoom: null,
});

describe("TimelineMap's frames", () => {
    let map: TimelineMap;
    let fake: FakeMap;

    beforeEach(async () => {
        HTMLCanvasElement.prototype.getContext = (() => ({})) as never;
        URL.createObjectURL ??= () => "blob:worker";
        map = new Timeline(document.createElement("div"), "light" as never, false, null, {}, { center: [25, 61], zoom: 6 }, 0);
        await map.init();
        fake = FakeMap.last;
    });

    /** Shows frame `at` with `next` ahead, as playing does, and lets the map render and load the tiles it asks for. */
    function play(at: number, next: number): void {
        map.show([frame(at)], [frame(next)]);
        fake.render();
        for (const time of [at, next]) fake.finish(`s0-${time}`);
        fake.fire("idle");
    }

    it("loads tiles only for the frame shown and the one ahead, not for every frame kept", () => {
        for (let time = 0; time < 10; time++) play(time, time + 1);
        const visible = fake.layers.filter((layer) => layer.visibility !== "none").map((layer) => layer.id);
        expect(visible).toEqual(["s0-9", "s0-10"]);
        expect(fake.layer("s0-9")!.opacity).toBe(0.8);
    });

    it("keeps showing the frame before while one made visible again loads its tiles anew", () => {
        play(1, 2);
        play(5, 6);
        fake.render();
        map.show([frame(1)]);
        // Until MapLibre renders, it still calls the frame's dropped source loaded.
        expect(fake.layer("s0-1")!.opacity).toBe(0);
        expect(fake.layer("s0-5")!.opacity).toBe(0.8);
        fake.render();
        fake.fire("idle");
        expect(fake.layer("s0-1")!.opacity).toBe(0);
        fake.finish("s0-1");
        fake.fire("idle");
        expect(fake.layer("s0-1")!.opacity).toBe(0.8);
        expect(fake.layer("s0-5")!.opacity).toBe(0);
        expect(fake.layer("s0-5")!.visibility).toBe("none");
    });
});

describe("TimelineMap's base map", () => {
    let map: TimelineMap;
    let fake: FakeMap;

    beforeEach(async () => {
        HTMLCanvasElement.prototype.getContext = (() => ({})) as never;
        URL.createObjectURL ??= () => "blob:worker";
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.useFakeTimers({ toFake: ["Date"] });
        map = new Timeline(document.createElement("div"), "light" as never, false, null, {}, { center: [25, 61], zoom: 6 }, 0);
        await map.init();
        fake = FakeMap.last;
        tiles.refreshToken.mockClear();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    /** Half a minute later, when what failed may be tried again. */
    const later = () => vi.setSystemTime(Date.now() + 30_000);

    it("asks for a style that couldn't be loaded again after a while, and not on every update", async () => {
        tiles.loadStyle.mockRejectedValueOnce(new Error("offline"));
        await map.setStyle("colorful", true, null);
        await map.setStyle("colorful", true, null);
        expect(fake.styles).toBe(0);
        later();
        await map.setStyle("colorful", true, null);
        expect(fake.styles).toBe(1);
        later();
        await map.setStyle("colorful", true, null);
        expect(fake.styles).toBe(1);
    });

    it("logs its own errors, not a source's refused frames, and asks for a new token at most every half a minute", () => {
        const refuse = (status?: number, sourceId = "versatiles-shortbread") => fake.fire("error", { error: { status }, sourceId });
        const counts = () => [vi.mocked(console.warn).mock.calls.length, tiles.refreshToken.mock.calls.length];
        for (const status of [403, 500]) refuse(status, "s0-1");
        expect(counts()).toEqual([0, 0]);
        refuse(500);
        expect(counts()).toEqual([1, 0]);
        for (const status of [403, 404, undefined]) refuse(status);
        expect(counts()).toEqual([2, 1]);
        later();
        refuse(403);
        expect(counts()).toEqual([3, 2]);
    });
});
