/**
 * When a card first comes into view. Starting a map is the card's most expensive moment, so a card further down the
 * dashboard, in a closed section or behind a conditional starts its map only when it is about to be seen.
 */

/** How far outside the viewport a card counts as about to be seen, so its map is ready when it scrolls in. */
export const AHEAD_MARGIN = "200px";

/**
 * Calls `onVisible` once, when `element` first comes within AHEAD_MARGIN of the viewport, and returns what stops
 * watching. Without IntersectionObserver (an old browser) it calls at once, as the card always did.
 */
export function whenVisible(element: Element, onVisible: () => void): () => void {
    if (typeof IntersectionObserver === "undefined") {
        onVisible();
        return () => {};
    }
    const observer = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer.disconnect();
            onVisible();
        },
        { rootMargin: AHEAD_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
}
