import { describe, expect, it } from "vitest";

import { parseOptions } from "../src/options";
import { minimumRows, naturalHeight } from "../src/size";

const options = (config: Record<string, unknown> = {}) => parseOptions({ sources: [], ...config });

describe("the card's height", () => {
    it("is seven rows by default, a header one more, and the compact layout four", () => {
        expect(naturalHeight(options(), "grid")).toBe(440);
        expect(naturalHeight(options({ title: "Rain" }), "grid")).toBe(504);
        expect(naturalHeight(options({ layout: "compact" }), "grid")).toBe(248);
        expect(naturalHeight(options({ layout: "compact", icon: "mdi:radar" }), "grid")).toBe(312);
    });

    it("ends on a whole row in a sections view with a map in pixels, and where the map does elsewhere", () => {
        expect(naturalHeight(options({ map_height: 300 }), "grid")).toBe(440);
        expect(naturalHeight(options({ map_height: 300 }), undefined)).toBe(394);
    });

    it("is never held lower than the map's buttons need", () => {
        expect(minimumRows(options())).toBe(5);
        expect(minimumRows(options({ title: "Rain" }))).toBe(6);
        expect(minimumRows(options({ layout: "compact" }))).toBe(3);
        expect(minimumRows(options({ layout: "compact", title: "Rain" }))).toBe(4);
    });
});
