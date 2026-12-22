// The five car classes of the driving simulation and the assist profiles
// (docs/sim-v3-design.md, 5). Wheelbase, track, wheels and bodies are those
// of the drawn cars (client/vehicle, at their drawn size). The two collision
// circles end where the bumpers of the drawn car do, front and rear.

import { DEG } from './constants.js';
import type { AssistProfile, CarClassId, VehicleParams } from './types.js';

export const CAR_CLASS_IDS: readonly CarClassId[] = ['bulli', 'pickup', 'sport', 'beetle', 'jeep'];

export interface AssistSettings {
    counterSteer: number;     // share of the slide the front wheels follow
    spinGuardAngle: number;   // slip angle from which the nose is turned back (rad)
    tractionSlip: number;     // wheelspin the traction control allows (1 = the tyre's peak)
}

export const ASSIST_PROFILES: Record<AssistProfile, AssistSettings> = {
    standard: { counterSteer: 0.6, spinGuardAngle: 32 * DEG, tractionSlip: 1.6 },
    touch: { counterSteer: 0.8, spinGuardAngle: 26 * DEG, tractionSlip: 1.1 }
};

// Everything except the assist values, which come from the profile, and
// the contact mass, which applyModifiers derives from mass
export type ClassParams = Omit<VehicleParams, 'counterSteer' | 'spinGuardAngle' | 'tractionSlip' | 'contactMass'>;

function carClass(p: Omit<ClassParams, 'massRatioCap' | 'restitutionWall'>): ClassParams {
    return { ...p, massRatioCap: 1.8, restitutionWall: 0.15 };
}

export const VEHICLE_CLASSES: Record<CarClassId, ClassParams> = {
    // Tall, soft, engine in the back: leans deep into every corner
    bulli: carClass({
        mass: 1500, bodyLength: 4.92, bodyWidth: 2.07, bodyHeight: 2.23,
        cgFront: 0.54, cgHeight: 0.6, yawRadius: 1.42,
        wheelbase: 2.76, trackWidth: 1.573, wheelRadius: 0.383,
        drive: 'rear', topSpeed: 50, accel: 7.2, gear1: 0.29, gear2: 0.49, gear3: 0.74, gear4: 1.08,
        redline: 5000, gearChange: 10, brakeDecel: 11,
        gripFront: 1.18, gripRear: 1.25, aeroGrip: 0.12,
        slipPeakFront: 8 * DEG, slipPeakRear: 6.5 * DEG, slideFront: 0.9, slideRear: 0.8,
        offroadGrip: 0.90, offroadDrag: 0.8,
        steerLock: 34 * DEG, steerFalloff: 14,
        suspFreq: 1.35, suspDamping: 0.38, suspTravel: 0.2, antiRollFront: 0.5, antiRollRear: 0.2,
        catchSpeed: 28, driftFill: 1.0,
        colliderRadius: 1.3, colliderOffset: 1.16, cornerReach: 0.18, bodyShift: 0.12
    }),
    // Heavy workhorse: slow to turn, hard to upset, pushes the most
    pickup: carClass({
        mass: 2000, bodyLength: 4.92, bodyWidth: 2.01, bodyHeight: 2.21,
        cgFront: 0.48, cgHeight: 0.58, yawRadius: 1.5,
        wheelbase: 2.76, trackWidth: 1.573, wheelRadius: 0.383,
        drive: 'rear', topSpeed: 47, accel: 7.1, gear1: 0.29, gear2: 0.49, gear3: 0.74, gear4: 1.08,
        redline: 4600, gearChange: 11, brakeDecel: 11,
        gripFront: 1.16, gripRear: 1.27, aeroGrip: 0.12,
        slipPeakFront: 8.5 * DEG, slipPeakRear: 6.5 * DEG, slideFront: 0.92, slideRear: 0.85,
        offroadGrip: 0.92, offroadDrag: 0.6,
        steerLock: 32 * DEG, steerFalloff: 14,
        suspFreq: 1.7, suspDamping: 0.42, suspTravel: 0.19, antiRollFront: 0.5, antiRollRear: 0.2,
        catchSpeed: 28, driftFill: 0.9,
        colliderRadius: 1.4, colliderOffset: 1.06, cornerReach: 0.15, bodyShift: -0.05
    }),
    // Porsche 356: low, stiff and exact, drifts deep
    sport: carClass({
        mass: 1200, bodyLength: 4.61, bodyWidth: 1.92, bodyHeight: 1.51,
        cgFront: 0.55, cgHeight: 0.45, yawRadius: 1.25,
        wheelbase: 2.415, trackWidth: 1.482, wheelRadius: 0.375,
        drive: 'rear', topSpeed: 55, accel: 10, gear1: 0.3, gear2: 0.5, gear3: 0.75, gear4: 1.08,
        redline: 7000, gearChange: 7, brakeDecel: 13,
        gripFront: 1.42, gripRear: 1.5, aeroGrip: 0.2,
        slipPeakFront: 7 * DEG, slipPeakRear: 6 * DEG, slideFront: 0.92, slideRear: 0.8,
        offroadGrip: 0.85, offroadDrag: 1.0,
        steerLock: 33 * DEG, steerFalloff: 16,
        suspFreq: 2.1, suspDamping: 0.5, suspTravel: 0.14, antiRollFront: 0.6, antiRollRear: 0.3,
        catchSpeed: 28, driftFill: 1.0,
        colliderRadius: 1.2, colliderOffset: 1.12, cornerReach: 0.09, bodyShift: -0.03
    }),
    // Light and lively, with a playful tail: it swings back so far that the
    // help to catch it has to come in at a lower speed
    beetle: carClass({
        mass: 900, bodyLength: 4.49, bodyWidth: 1.69, bodyHeight: 1.65,
        cgFront: 0.57, cgHeight: 0.5, yawRadius: 1.15,
        wheelbase: 2.64, trackWidth: 1.427, wheelRadius: 0.36,
        drive: 'rear', topSpeed: 48, accel: 9, gear1: 0.29, gear2: 0.49, gear3: 0.74, gear4: 1.08,
        redline: 6000, gearChange: 8, brakeDecel: 12,
        gripFront: 1.28, gripRear: 1.28, aeroGrip: 0.1,
        slipPeakFront: 7.5 * DEG, slipPeakRear: 6.5 * DEG, slideFront: 0.92, slideRear: 0.76,
        offroadGrip: 0.90, offroadDrag: 0.8,
        steerLock: 36 * DEG, steerFalloff: 14,
        suspFreq: 1.65, suspDamping: 0.42, suspTravel: 0.18, antiRollFront: 0.4, antiRollRear: 0.25,
        catchSpeed: 22, driftFill: 1.15,
        colliderRadius: 1.1, colliderOffset: 1.13, cornerReach: 0.13, bodyShift: 0.05
    }),
    // All-wheel drive Typ 181: long springs, at home off the road
    jeep: carClass({
        mass: 1700, bodyLength: 4.35, bodyWidth: 1.89, bodyHeight: 1.73,
        cgFront: 0.5, cgHeight: 0.55, yawRadius: 1.35,
        wheelbase: 2.76, trackWidth: 1.576, wheelRadius: 0.37,
        drive: 'all', topSpeed: 49, accel: 7.8, gear1: 0.28, gear2: 0.48, gear3: 0.73, gear4: 1.08,
        redline: 5200, gearChange: 9, brakeDecel: 11,
        gripFront: 1.19, gripRear: 1.21, aeroGrip: 0.1,
        slipPeakFront: 9 * DEG, slipPeakRear: 8 * DEG, slideFront: 0.94, slideRear: 0.86,
        offroadGrip: 1.00, offroadDrag: 0.2,
        steerLock: 34 * DEG, steerFalloff: 14,
        suspFreq: 1.4, suspDamping: 0.42, suspTravel: 0.3, antiRollFront: 0.35, antiRollRear: 0.2,
        catchSpeed: 28, driftFill: 0.9,
        colliderRadius: 1.4, colliderOffset: 0.82, cornerReach: 0.25, bodyShift: -0.14
    })
};

export function isCarClassId(value: unknown): value is CarClassId {
    return typeof value === 'string' && (CAR_CLASS_IDS as readonly string[]).includes(value);
}

// Fresh base params for a class and assist profile (SimCar.base)
export function createVehicleParams(classId: CarClassId, profile: AssistProfile = 'standard'): VehicleParams {
    const values = VEHICLE_CLASSES[classId];
    return { ...values, ...ASSIST_PROFILES[profile], contactMass: values.mass };
}

/** How far the collision circles reach from the car's position in any direction (m). */
export function hullReach(p: VehicleParams): number {
    return Math.abs(p.bodyShift) + p.colliderOffset + p.colliderRadius;
}

/** How far they reach ahead of it. */
export function frontReach(p: VehicleParams): number {
    return p.bodyShift + p.colliderOffset + p.colliderRadius;
}
