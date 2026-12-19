import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HomeAssistant } from "../src/hass";
import type { MapTimelineCard } from "../src/map-timeline-card";

// happy-dom has no WebGL, and the tile proxy is Home Assistant's; the card is tested without its map.
const drawn = vi.hoisted(() => ({ starts: 0, fails: "" }));
vi.mock("../src/map-tiles", () => ({
    ensureToken: async () => {},
    MapError: class extends Error {
        constructor(public reason: string) {
            super(reason);
        }
    },
}));
vi.mock("../src/map", async () => {
    const { MapError } = await import("../src/map-tiles");
    return {
        frameKey: (source: number, time: number) => `s${source}-${time}`,
        TimelineMap: class {
            async init() {
                drawn.starts += 1;
                if (drawn.fails) throw new MapError(drawn.fails as "webgl", "made up");
            }
            async setStyle() {}
            show() {}
            clear() {}
            setPoints() {}
            setShapes() {}
            setAttribution() {}
            setCovered() {}
            jumpTo() {}
            destroy() {}
        },
    };
});
// In view at once, unless a test keeps the card waiting.
const near = vi.hoisted(() => ({ waiting: false, show: () => {}, view: (() => {}) as (inView: boolean) => void }));
vi.mock("../src/visibility", () => ({
    whenNearView: (_: Element, onNear: () => void) => {
        near.show = onNear;
        if (!near.waiting) onNear();
        return () => {};
    },
    watchView: (_: Element, onChange: (inView: boolean) => void) => {
        near.view = onChange;
        return () => {};
    },
}));

await import("../src/map-timeline-card");

const LIGHTNING = { type: "geo_location", source: "blitzortung", name: "Lightning" };
const PARTS = [".toggle", ".controls", ".player"];

async function settle(card: MapTimelineCard): Promise<void> {
    await card.updateComplete;
    // The map starts after the first render, and draws on the next.
    await new Promise((resolve) => setTimeout(resolve));
    await card.updateComplete;
}

async function mount(config: Record<string, unknown>): Promise<MapTimelineCard> {
    const card = document.createElement("map-timeline-card") as MapTimelineCard;
    card.setConfig({ type: "custom:map-timeline-card", ...config });
    card.hass = { states: {}, themes: { darkMode: true }, locale: { language: "en" } } as unknown as HomeAssistant;
    document.body.append(card);
    await settle(card);
    return card;
}

/** What the card says in place of everything else. */
function blocked(card: MapTimelineCard) {
    const message = card.shadowRoot!.querySelector(".blocked .look-message");
    return (
        message && {
            icon: message.querySelector("ha-icon")!.getAttribute("icon"),
            text: message.querySelector(".look-message-words")!.textContent,
        }
    );
}

const shown = (card: MapTimelineCard) => PARTS.filter((part) => card.shadowRoot!.querySelector(part));

beforeEach(() => {
    drawn.starts = 0;
    drawn.fails = "";
    near.waiting = false;
});

afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
});

describe("map-timeline-card", () => {
    it.each(["full", "compact"])("asks for sources when it has none and starts no map, in the %s layout", async (layout) => {
        const card = await mount({ layout, title: "Rain", sources: [] });
        expect(blocked(card)).toEqual({ icon: "mdi:cog-outline", text: "Add the map layers in the card's settings" });
        expect(card.shadowRoot!.querySelector(".look-title")!.textContent).toBe("Rain");
        expect(shown(card)).toEqual([]);
        expect(drawn.starts).toBe(0);

        card.setConfig({ type: "custom:map-timeline-card", layout, sources: [LIGHTNING] });
        await settle(card);
        expect(blocked(card)).toBeNull();
        expect(shown(card)).toEqual(PARTS);
        expect(drawn.starts).toBe(1);
    });

    it("leaves nothing to focus on a map whose sources were removed", async () => {
        const card = await mount({ sources: [LIGHTNING] });
        const map = card.shadowRoot!.querySelector(".map")!;
        expect(map.hasAttribute("inert")).toBe(false);
        card.setConfig({ type: "custom:map-timeline-card", sources: [] });
        await settle(card);
        expect(map.hasAttribute("inert")).toBe(true);
    });

    it("says only why its map can't be drawn, and tries again once it is put back on the page", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        drawn.fails = "webgl";
        const card = await mount({ sources: [LIGHTNING] });
        expect(blocked(card)).toEqual({
            icon: "mdi:help-circle-outline",
            text: "This browser can't draw the map, as it has no WebGL 2",
        });
        expect(shown(card)).toEqual([]);
        expect(drawn.starts).toBe(1);

        drawn.fails = "";
        card.remove();
        document.body.append(card);
        await settle(card);
        expect(blocked(card)).toBeNull();
        expect(drawn.starts).toBe(2);
    });

    it("stands still while playing out of view, and plays on once it is back", async () => {
        const card = await mount({ sources: [{ ...LIGHTNING, step_minutes: 5 }] });
        const strike = (minutes: number) => ({
            entity_id: `geo_location.strike_${minutes}`,
            state: "10",
            attributes: {
                latitude: 61,
                longitude: 25,
                source: "blitzortung",
                publication_date: new Date(Date.now() - minutes * 60_000).toISOString(),
            },
        });
        const strikes = [50, 40, 30, 20, 10].map(strike);
        card.hass = { ...card.hass!, states: Object.fromEntries(strikes.map((state) => [state.entity_id, state])) };
        await settle(card);

        vi.useFakeTimers();
        try {
            card.shadowRoot!.querySelector<HTMLButtonElement>(".play")!.click();
            const at = () => (card as unknown as { at: number }).at;
            const start = at();
            vi.advanceTimersByTime(1000);
            const played = at();
            expect(played).toBeGreaterThan(start);

            near.view(false);
            vi.advanceTimersByTime(5000);
            expect(at()).toBe(played);

            near.view(true);
            vi.advanceTimersByTime(1000);
            expect(at()).toBeGreaterThan(played);
        } finally {
            vi.useRealTimers();
        }
    });

    it("starts its map only once it is nearly in view", async () => {
        near.waiting = true;
        const card = await mount({ sources: [LIGHTNING] });
        expect(drawn.starts).toBe(0);
        expect(shown(card)).toEqual(PARTS);
        near.show();
        await settle(card);
        expect(drawn.starts).toBe(1);
    });
});
