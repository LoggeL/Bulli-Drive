// Fixed-step constants and tuning values of the v2 driving simulation
// (docs/phase-1a-design.md, sections 5 and 6.1). Units are SI throughout:
// metres, seconds, kilograms, radians; speeds in m/s.

export const SIM_HZ = 60;
export const DT = 1 / SIM_HZ;
// The rigid body, its wheels and the contacts are integrated in this many
// substeps per tick (240 Hz), independent of speed and of the number of
// cars, so client replay and server take the same path.
export const SUBSTEPS = 4;
export const SUB_DT = DT / SUBSTEPS;
export const V_ABS = 85;    // m/s, top speed cap incl. Turbo + Boost (306 km/h)
export const V_SAFE = 90;   // m/s, safety clamp on |v|

export const DEG = Math.PI / 180;

// VehicleInput.buttons bits (held state). Bit 4 was the jump (removed,
// docs/phase-1a-design.md 26); the sim ignores it and clampInput drops it.
export const BTN_HANDBRAKE = 1;
export const BTN_BOOST = 2;
export const BTN_RESET = 8;   // must be held for RESET_HOLD_TICKS
export const BTN_MASK = BTN_HANDBRAKE | BTN_BOOST | BTN_RESET;

// Ticks the world collision stays off after a Party ghost ended inside a
// building, at most (section 7.3, step 5)
export const GHOST_EXIT_TICKS = 180;

// Global tuning values. One mutable object so the lil-gui panel can write
// into it; the server always runs with these defaults.
export const SIM_TUNING = {
    // Gravity on the body, everywhere (m/s²)
    GRAVITY: 9.81,
    // The same number for the quasi-static speed estimates outside the sim
    // (race/racingLine.ts, map/drivability.ts); the sim itself never reads it
    G_SLOPE: 9.81,
    G_TIRE: 9.81,
    DRIVE_EXP: 1.1,
    // Suspension (docs/sim-v3-design.md, 5): damping of the wheel moving up
    // and down as shares of the class's damping ratio, start of the bump
    // rubber as a share of the travel, its stiffness against the spring's
    SUSP_BUMP: 0.75,
    SUSP_REBOUND: 1.25,
    BUMP_FROM: 0.55,
    BUMP_STIFFNESS: 5,
    // A sudden rise of the ground under a wheel (a kerb, a ramp's edge)
    // above this (m) costs the speed that lifts the car
    STEP_FROM: 0.01,
    // Tyres: slip ratio of the peak, loss of grip per static load on top,
    // and the speed below which the slip is taken against this speed (m/s)
    SLIP_RATIO_PEAK: 0.11,
    LOAD_SENSITIVITY: 0.1,
    // Anti-lock brakes: most slip under the foot brake, as a share of the peak
    ABS_SLIP: 1,
    V_LOW: 1,
    // Rolling resistance on a hard road (m/s²)
    ROLL: 0.15,
    // Drivetrain: engine brake as a share of the drive in the same gear,
    // rotating mass of a wheel and of the engine (kg m²)
    ENGINE_BRAKE: 0.25,
    WHEEL_INERTIA: 1.2,
    ENGINE_INERTIA: 0.12,
    // Limited slip differential: share of a speed difference it takes away
    // per substep
    DIFF_LOCK: 0.12,
    // Reverse
    REV_TOP: 12,
    REVERSE_HOLD_TICKS: 8,
    // A car without throttle slower than this (m/s) holds its brakes
    HOLD_SPEED: 0.6,
    // Below this (m/s, rad/s) for a tick a car without input stands still
    REST_SPEED: 0.01,
    // Handbrake torque at the rear against the class's brakes
    HANDBRAKE: 1.6,
    // Steering rate of the road wheels (rad/s), and the speed (m/s) at which
    // it has halved
    STEER_RATE_IN: 3.2,
    STEER_RATE_OUT: 5,
    STEER_RATE_FADE: 45,
    // Steering assist: slip angle the front tyres are steered to at most,
    // as a share of their peak
    STEER_SLIP_MAX: 1.15,
    // How far released front wheels turn into a slide (1 = the direction of travel)
    SELF_ALIGN: 1.15,
    // Stability assist: spin guard stiffness (1/s²), slip angle damping
    // (1/s) from this slip angle on, yaw damping at high speed (1/s)
    K_SPIN: 12,
    K_BD: 3,
    BETA_DAMP_FROM: 6 * DEG,
    // Catching a slide at speed: extra damping of the slip angle rate while the
    // driver steers against the slide (1/s), judged by where the slip angle will
    // be in so many seconds, so that the car does not swing over to the other side
    CATCH_DAMP: 6,
    CATCH_LEAD: 0.2,
    YAW_DAMP_HIGH: 0.8,
    // Limit of the angular velocity about each axis of the body (rad/s)
    R_MAX: 9,
    // Air: turning by the player (rad/s²) and the rate it goes up to (rad/s)
    AIR_PITCH: 1.8,
    AIR_YAW: 1.2,
    AIR_ROLL: 2.4,
    AIR_RATE_MAX: 0.7,
    AIR_ROLL_RATE_MAX: 2,
    // Body on the ground: friction, rebound
    HULL_FRICTION: 0.35,
    HULL_RESTITUTION: 0.1,
    // Righting an overturned car: after this many ticks, with this turning
    // speed (rad/s) and strength (rad/s²); after RIGHT_GIVE_UP ticks it is reset
    RIGHT_AFTER_TICKS: 90,
    RIGHT_RATE: 2.4,
    RIGHT_ACCEL: 30,
    RIGHT_GIVE_UP: 250,
    // Boost: extra push (m/s²) towards BOOST_ADD (m/s) above the top speed
    BOOST_ACCEL: 8,
    BOOST_ADD: 20,
    BOOST_DRAIN: 0.45,      // meter per second
    BOOST_MIN: 0.15,        // meter needed to start a boost
    DRIFT_FILL: 0.42,
    AIR_FILL: 0.10,
    // Default boost-pad re-trigger cooldown (ticks)
    BOOST_PAD_COOLDOWN_TICKS: 30,
    RESET_HOLD_TICKS: 30,
    RESET_GHOST_TICKS: 120,
    // Global knob on every tyre
    gripScale: 1.0,
    // Wall contact
    WALL_FRICTION: 0.15,
    WALL_BOUNCE_MAX: 3,
    WALL_DOMEGA_MAX: 2.5,
    // Height (m) above the wheels at which walls and other cars hit the body
    BUMPER_HEIGHT: 0.5,
    // Most a single contact changes the pitch and roll rate (rad/s)
    CONTACT_TILT_MAX: 1.8,
    // Car-car contact
    CAR_RESTITUTION: 0.25,
    CAR_BOUNCE_MAX: 4,
    CAR_FRICTION: 0.3,
    CONTACT_SPIN_MAX: 6,        // fastest yaw rate a wall or a car can give (rad/s)
    CONTACT_DOMEGA_CAP: 2.5,    // Σ|Δω| per car and tick
    CONTACT_DV_CAP: 30,         // Σ|Δv| per car and tick
    CONTACT_SLOP: 0.01,
    CONTACT_CORRECTION: 0.8,
    CONTACT_MAX_CORRECTION: 0.5
};

export type SimTuning = typeof SIM_TUNING;

// Fresh copy of the shipped defaults, e.g. to undo panel changes in tests
export const SIM_TUNING_DEFAULTS: Readonly<SimTuning> = Object.freeze({ ...SIM_TUNING });
