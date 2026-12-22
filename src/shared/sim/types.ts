// Data shapes of the v2 driving simulation (docs/phase-1a-design.md,
// section 5). State and params are plain objects; the sim mutates them in
// place and never allocates per tick.

export type CarClassId = 'bulli' | 'pickup' | 'sport' | 'beetle' | 'jeep';
export type DriveLayout = 'rear' | 'all';
export type AssistProfile = 'standard' | 'touch';

// Quantised already in 1a, so client and server compute identical values in 1b
export interface VehicleInput {
    steer: number;      // int -127..127, + = left
    throttle: number;   // int 0..255
    brake: number;      // int 0..255; brakes, reverses after REVERSE_HOLD_TICKS at a standstill
    buttons: number;    // BTN_* bit mask (held state)
}

export interface VehicleState {
    // Pose (m, rad). y = underside of the car at the wheels: the ground
    // height while the wheels touch it (docs/phase-1a-design.md, 26)
    x: number; y: number; z: number;
    yaw: number;
    // Velocity (world, m/s) and yaw rate (rad/s, + = left). vy is the
    // vertical speed of the body (sprung mass)
    vx: number; vy: number; vz: number;
    yawRate: number;
    // Attitude (sim v3, docs/sim-v3-design.md 2): Euler angles in the order
    // Y-X-Z with yaw, exactly three.js' rotation.set(pitch, yaw, roll, 'YXZ').
    // pitch > 0 = nose down, roll > 0 = left side up. The rates are the
    // angular velocity in the body frame (about its up, left and forward
    // axes: yawRate, pitchRate, rollRate)
    pitch: number; roll: number;
    pitchRate: number; rollRate: number;
    // Angular speed of each wheel (rad/s, + = rolling forwards)
    wFL: number; wFR: number; wRL: number; wRR: number;
    // Drivetrain: engine speed (1/min), gear (0 = reverse, 1.. = forward)
    // and the ticks left of a gear change (no drive while > 0)
    rpm: number;
    gear: number;
    shiftTicks: number;
    // How hard the tyres slide, int 0 (rolling) .. 255 (full slide, locked
    // or spinning): smoke, marks and squeal, also of remote cars
    skid: number;
    // Filter states - part of the 1b snapshot, or the replay diverges
    steerAngle: number;    // road wheel angle δ (rad), rate limited
    loadX: number;         // low-pass filtered longitudinal acceleration (m/s²)
    rearGrip: number;      // 0..1, handbrake blend
    betaPrev: number;      // slip angle of the previous tick
    // Ground
    grounded: boolean;     // the wheels touch the ground
    airTicks: number;      // ticks since leaving the ground (air fill)
    susp: number;          // body above its rest position over the wheels (m): + extended, - compressed
    // Gameplay
    boostMeter: number;    // 0..1
    boosting: boolean;
    driftTicks: number;    // > 0 while drifting (hysteresis), gameplay only
    driftLowTicks: number; // ticks below the exit threshold
    wallTicks: number;     // ticks since the last wall contact (saturates at 255)
    resetHold: number;     // ticks reset has been held
    reverseHold: number;   // ticks of brake at a standstill
    ghostTicks: number;    // contact ghost after reset/respawn (no car contact only)
    ghostExit: number;     // ticks world collision stays off after a Party ghost ended in a collider
    wasGhost: boolean;     // Party ghost in the previous tick
    scale: number;         // 1..MEGA_SCALE, eases
    draft: number;         // 0..1 slipstream strength, rate limited (race world only)
    waterTicks: number;    // ticks in the water (docs/phase-3-design.md, 7), saturates at 255
}

export interface VehicleParams {
    mass: number;           // kg
    wheelbase: number;      // L (m)
    cgFront: number;        // a/L
    cgHeight: number;       // m
    yawRadius: number;      // rg (m), Iz = m·rg²
    drive: DriveLayout;
    topSpeed: number;       // vtop (m/s), exact at full throttle
    accel: number;          // A (m/s²) from a standstill
    brakeDecel: number;     // m/s²
    gripFront: number; gripRear: number;          // μ (g)
    aeroGrip: number;       // grip bonus at vtop (0.25 = +25 %)
    slipPeakFront: number; slipPeakRear: number;  // rad
    slideFront: number; slideRear: number;        // remaining grip beyond 2·α_peak
    handbrakeGrip: number;  // rear grip factor with the handbrake pulled
    steerLock: number;      // δ0 (rad)
    steerFalloff: number;   // vS (m/s)
    driftFill: number;      // class factor of the boost fill
    offroadGrip: number; offroadDrag: number;     // take effect in phase 3
    // Per-class suspension & chassis personality (scaled by SIM_TUNING global baselines)
    suspFreq: number;       // natural frequency (Hz)
    suspDamping: number;    // damping ratio (zeta)
    suspTravel: number;     // compression travel from rest to bump stop (m)
    rollGain: number;       // lateral roll response factor (for visual chassis lean)
    pitchGain: number;      // longitudinal squat/dive response factor
    // Wheels (sim v3): distance between the left and right wheels, radius of
    // the tyre (m)
    trackWidth: number;
    wheelRadius: number;
    colliderRadius: number; // r of the two circles
    colliderOffset: number; // c: circle centres at ±c along the heading
    counterSteer: number;   // K_CS (assist profile)
    spinGuardAngle: number; // β0 (rad) (assist profile)
    contactMass: number;    // effective contact mass: mass × Mega/Shield, set by applyModifiers
    massRatioCap: number;   // R (1.8; Mega 3.5)
    restitutionWall: number;
}

export interface VehicleModifiers {
    turbo: boolean;
    mega: boolean;
    ghost: boolean;   // Party ghost: no car contact AND no world colliders (world border still applies)
    shield: boolean;  // shield powerup or respawn shield
    launch: boolean;  // perfect race start: more acceleration (race rule)
    bogged: boolean;  // early race start: less acceleration (race rule)
}

export type DriftTier = 0 | 1 | 2 | 3;

// Reset every tick and written in place (no allocation)
export interface StepEvents {
    wallImpact: number;     // max normal speed into a wall (m/s)
    wallX: number; wallZ: number;  // contact point of the strongest wall hit
    carImpact: number;      // max |Δv| from car contact (m/s)
    carImpactId: string;    // opponent of the strongest contact ('' = none)
    landedImpact: number;   // vertical impact speed
    boostStarted: boolean;
    drifting: boolean;
    driftTier: DriftTier;   // sustained drift mini-turbo charge tier (0..3)
    driftKick: number;      // drift-release mini-turbo speed impulse applied this tick (m/s)
    boostPadId: string;     // boost pad triggered this tick ('' = none)
    boostPadTriggered: boolean;
    surface: number;        // surface ID under car centre (-1 while airborne)
    surfaceFront: number;   // surface ID under front axle (-1 while airborne)
    surfaceRear: number;    // surface ID under rear axle (-1 while airborne)
    reset: boolean;
    gearShift: number;      // new gear of a shift that started this tick, -1 = none
    scrape: number;         // body scraping over the ground (m/s of sliding speed), 0 = none
}

// One wheel for the renderer and the effects, in the order FL, FR, RL, RR.
// Not part of the state: derived from the pose and the ground (wheels.ts)
export interface WheelContact {
    contact: boolean;       // the tyre touches the ground
    x: number; y: number; z: number;  // contact point, or the lowest point of a hanging wheel (world)
    travel: number;         // hub above its rest position on the body (m): + compressed, - hanging
    load: number;           // tyre load (N); 0 where only the pose is known (remote cars)
    slip: number;           // 0 = rolling .. 1 = sliding
    surface: number;        // surface ID under the wheel, -1 in the air
}

export interface SimCar {
    id: string;
    state: VehicleState;
    input: VehicleInput;
    base: VehicleParams;         // class + assist profile
    params: VehicleParams;       // effective (applyModifiers writes into it)
    mods: VehicleModifiers;
    kinematic: boolean;          // 1a: remote proxy; pose/velocity set from outside
    contactScale: number;        // 1 for real cars; 1a proxies: impulse only on the partner
    events: StepEvents;
    // The wheels after the last tick (telemetry, not part of the snapshot)
    wheels: WheelContact[];
    // Per-tick accumulators for the contact caps (Σ|Δv|, Σ|Δω|), reset by stepWorld
    contactDv: number;
    contactDw: number;
    // Deterministic boost-pad cooldown (kept off VehicleState so net snapshots stay unchanged)
    boostPadCooldown: number;
    lastBoostPadId: string;
    lastTickX: number;
    lastTickZ: number;
}

export function createVehicleState(): VehicleState {
    return {
        x: 0, y: 0, z: 0,
        yaw: 0,
        vx: 0, vy: 0, vz: 0,
        yawRate: 0,
        pitch: 0, roll: 0,
        pitchRate: 0, rollRate: 0,
        wFL: 0, wFR: 0, wRL: 0, wRR: 0,
        rpm: 0,
        gear: 1,
        shiftTicks: 0,
        skid: 0,
        steerAngle: 0,
        loadX: 0,
        rearGrip: 1,
        betaPrev: 0,
        grounded: true,
        airTicks: 0,
        susp: 0,
        boostMeter: 0,
        boosting: false,
        driftTicks: 0,
        driftLowTicks: 0,
        wallTicks: 255,
        resetHold: 0,
        reverseHold: 0,
        ghostTicks: 0,
        ghostExit: 0,
        wasGhost: false,
        scale: 1,
        draft: 0,
        waterTicks: 0
    };
}

// Copies every field, e.g. into the prediction history or the render
// interpolation's prev/curr pair. No allocation.
export function copyVehicleState(dst: VehicleState, src: VehicleState): VehicleState {
    dst.x = src.x; dst.y = src.y; dst.z = src.z;
    dst.yaw = src.yaw;
    dst.vx = src.vx; dst.vy = src.vy; dst.vz = src.vz;
    dst.yawRate = src.yawRate;
    dst.pitch = src.pitch; dst.roll = src.roll;
    dst.pitchRate = src.pitchRate; dst.rollRate = src.rollRate;
    dst.wFL = src.wFL; dst.wFR = src.wFR; dst.wRL = src.wRL; dst.wRR = src.wRR;
    dst.rpm = src.rpm;
    dst.gear = src.gear;
    dst.shiftTicks = src.shiftTicks;
    dst.skid = src.skid;
    dst.steerAngle = src.steerAngle;
    dst.loadX = src.loadX;
    dst.rearGrip = src.rearGrip;
    dst.betaPrev = src.betaPrev;
    dst.grounded = src.grounded;
    dst.airTicks = src.airTicks;
    dst.susp = src.susp;
    dst.boostMeter = src.boostMeter;
    dst.boosting = src.boosting;
    dst.driftTicks = src.driftTicks;
    dst.driftLowTicks = src.driftLowTicks;
    dst.wallTicks = src.wallTicks;
    dst.resetHold = src.resetHold;
    dst.reverseHold = src.reverseHold;
    dst.ghostTicks = src.ghostTicks;
    dst.ghostExit = src.ghostExit;
    dst.wasGhost = src.wasGhost;
    dst.scale = src.scale;
    dst.draft = src.draft;
    dst.waterTicks = src.waterTicks;
    return dst;
}

export function createVehicleInput(): VehicleInput {
    return { steer: 0, throttle: 0, brake: 0, buttons: 0 };
}

export function createVehicleModifiers(): VehicleModifiers {
    return { turbo: false, mega: false, ghost: false, shield: false, launch: false, bogged: false };
}

export function createStepEvents(): StepEvents {
    const events = {} as StepEvents;
    resetStepEvents(events);
    return events;
}

export function resetStepEvents(ev: StepEvents): void {
    ev.wallImpact = 0;
    ev.wallX = 0;
    ev.wallZ = 0;
    ev.carImpact = 0;
    ev.carImpactId = '';
    ev.landedImpact = 0;
    ev.boostStarted = false;
    ev.drifting = false;
    ev.driftTier = 0;
    ev.driftKick = 0;
    ev.boostPadId = '';
    ev.boostPadTriggered = false;
    ev.surface = 0;
    ev.surfaceFront = 0;
    ev.surfaceRear = 0;
    ev.reset = false;
    ev.gearShift = -1;
    ev.scrape = 0;
}

export const WHEEL_COUNT = 4;

export function createWheelContacts(): WheelContact[] {
    return Array.from({ length: WHEEL_COUNT }, () => ({
        contact: true, x: 0, y: 0, z: 0, travel: 0, load: 0, slip: 0, surface: 0
    }));
}
