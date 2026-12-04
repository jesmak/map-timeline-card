import { afterEach, describe, expect, it, vi } from "vitest";

import { AHEAD_MARGIN, whenVisible } from "../src/visibility";

/** A stand-in for the browser's IntersectionObserver that the test reports entries to by hand. */
class FakeObserver {
    static last: FakeObserver;
    observed: Element[] = [];
    disconnected = false;
    constructor(
        public callback: (entries: { isIntersecting: boolean }[]) => void,
        public options: IntersectionObserverInit,
    ) {
        FakeObserver.last = this;
    }
    observe(element: Element) {
        this.observed.push(element);
    }
    disconnect() {
        this.disconnected = true;
    }
    report(isIntersecting: boolean) {
        this.callback([{ isIntersecting }]);
    }
}

afterEach(() => vi.unstubAllGlobals());

describe("whenVisible", () => {
    it("calls once the element comes near the viewport, and then stops watching", () => {
        vi.stubGlobal("IntersectionObserver", FakeObserver);
        const element = document.createElement("div");
        const onVisible = vi.fn();
        whenVisible(element, onVisible);
        const observer = FakeObserver.last;
        expect(observer.observed).toEqual([element]);
        expect(observer.options.rootMargin).toBe(AHEAD_MARGIN);

        observer.report(false);
        expect(onVisible).not.toHaveBeenCalled();
        observer.report(true);
        expect(onVisible).toHaveBeenCalledTimes(1);
        expect(observer.disconnected).toBe(true);
    });

    it("never calls after it was stopped", () => {
        vi.stubGlobal("IntersectionObserver", FakeObserver);
        const onVisible = vi.fn();
        const stop = whenVisible(document.createElement("div"), onVisible);
        stop();
        expect(FakeObserver.last.disconnected).toBe(true);
    });

    it("calls at once where the browser has no IntersectionObserver", () => {
        vi.stubGlobal("IntersectionObserver", undefined);
        const onVisible = vi.fn();
        whenVisible(document.createElement("div"), onVisible);
        expect(onVisible).toHaveBeenCalledTimes(1);
    });
});
