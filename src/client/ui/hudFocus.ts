// Whether the driver is under way: then the parts of the HUD nobody needs at
// speed step back (body.hud-rolling, style.css): the mode chip, the seldom
// used buttons and, after a while, the key hints. Whoever stops gets them
// back. Slow and late on purpose, so parking, a crash or a turn in the road
// does not make the HUD flicker.

const ROLLING_KMH = 25;
const ROLLING_AFTER_MS = 2500;
const STANDING_KMH = 6;
const STANDING_AFTER_MS = 1000;

export class HudFocus {
    rolling = false;
    /** Since when the speed has asked for the other state, null: it does not */
    private since: number | null = null;

    /** Every frame, with the speed shown and the time in ms; true: `rolling` changed. */
    update(kmh: number, now: number): boolean {
        const wantsChange = this.rolling ? kmh < STANDING_KMH : kmh > ROLLING_KMH;
        if (!wantsChange) {
            this.since = null;
            return false;
        }
        this.since ??= now;
        if (now - this.since < (this.rolling ? STANDING_AFTER_MS : ROLLING_AFTER_MS)) return false;
        this.rolling = !this.rolling;
        this.since = null;
        return true;
    }
}
