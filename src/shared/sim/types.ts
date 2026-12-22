// Data shapes of the driving simulation (docs/sim-v3-design.md, 2). State
// and params are plain objects; the sim mutates them in place and never
// allocates per tick.

import type { Rig } from './rig.js';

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
    // Pose (m, rad): the point of the body under the centre of gravity that
    // lies on the ground when the car stands on a level road. y is below the
    // ground while the springs are compressed, above it in flight
    x: number; y: number; z: number;
    yaw: number;
    // Velocity of the centre of gravity (world, m/s) and yaw rate (rad/s,
    // + = left)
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
    steerAngle: number;    // road wheel angle δ (rad), rate limited
    // Ground
    grounded: boolean;     // a wheel touches the ground
    airTicks: number;      // ticks since the last wheel left the ground (air fill)
    overTicks: number;     // ticks lying on the side or the roof; from RIGHT_AFTER_TICKS on the car rights itself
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
    // Body: mass (kg), its size (m) and the centre of gravity
    mass: number;
    bodyLength: number; bodyWidth: number; bodyHeight: number;
    cgFront: number;        // a/L: centre of gravity behind the front axle as a share of the wheelbase
    cgHeight: number;       // above the ground at rest (m)
    yawRadius: number;      // radius of gyration about the vertical axis (m), Iyaw = m·rg²
    // Wheels: wheelbase L, distance between the left and right wheels,
    // radius of the tyre (m)
    wheelbase: number;
    trackWidth: number;
    wheelRadius: number;
    // Drivetrain (drivetrain.ts)
    drive: DriveLayout;
    topSpeed: number;       // vtop (m/s), where drive and drag balance on the level
    accel: number;          // strongest push in first gear (m/s²)
    gear1: number; gear2: number; gear3: number; gear4: number;   // speed at the redline as a share of vtop
    redline: number;        // 1/min
    gearChange: number;     // ticks without drive while changing up
    brakeDecel: number;     // m/s² with the brake fully down, where the tyres hold it
    // Tyres (tire.ts)
    gripFront: number; gripRear: number;          // μ at the static load
    aeroGrip: number;       // downforce at vtop as a share of the weight
    slipPeakFront: number; slipPeakRear: number;  // slip angle of the most grip (rad)
    slideFront: number; slideRear: number;        // share of the grip left in a full slide
    offroadGrip: number; offroadDrag: number;     // factors on unpaved ground
    // Steering
    steerLock: number;      // δ0 (rad)
    steerFalloff: number;   // vS (m/s)
    // Suspension (suspension.ts)
    suspFreq: number;       // natural frequency of the body on its springs (Hz)
    suspDamping: number;    // damping ratio (zeta)
    suspTravel: number;     // travel of a wheel up and down from its rest position (m)
    antiRollFront: number; antiRollRear: number;  // anti-roll bar as a share of the axle's spring rate
    catchSpeed: number;     // speed (m/s) from which opposite lock is helped fully against the swing to the other side
    driftFill: number;      // class factor of the boost fill
    colliderRadius: number; // r of the two circles
    colliderOffset: number; // c: circle centres at ±c along the heading from the middle of the body
    cornerReach: number;    // how far the corners of the body stand out of the circles towards 45° (m)
    bodyShift: number;      // the middle of the body ahead of the centre of gravity (m)
    // Assist profile
    counterSteer: number;   // share of the slip angle the wheels steer against
    spinGuardAngle: number; // β0 (rad)
    tractionSlip: number;   // most slip of a driven wheel, as a share of the tyre's peak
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
    landedImpact: number;   // speed into the ground at the end of a flight (m/s)
    boostStarted: boolean;
    drifting: boolean;
    driftTier: DriftTier;   // how long the drift has been held (0..3)
    driftKick: number;      // share of the boost meter a clean drift earned as it ended this tick (0..1)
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

// SimCar.lastRoad without a road
export const ROAD_UNKNOWN = -1;
export const ROAD_NONE = -2;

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
    // Working values of the sim, rebuilt from the state every tick (rig.ts)
    rig: Rig;
    // Per-tick accumulators for the contact caps (Σ|Δv|, Σ|Δω|), reset by stepWorld
    contactDv: number;
    contactDw: number;
    // Deterministic boost-pad cooldown (kept off VehicleState so net snapshots stay unchanged)
    boostPadCooldown: number;
    lastBoostPadId: string;
    // The road it drove on last, for a reset (index in the map's network;
    // ROAD_UNKNOWN: not looked yet, ROAD_NONE: none so far). No state of the
    // tick: the prediction carries it along like the pad above
    lastRoad: number;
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
        grounded: true,
        airTicks: 0,
        overTicks: 0,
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
    dst.grounded = src.grounded;
    dst.airTicks = src.airTicks;
    dst.overTicks = src.overTicks;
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
