// The five car classes of the v2 driving simulation and the assist profiles
// (docs/phase-1a-design.md, sections 6.1 and 9). Body sizes come from the
// meshes in client/entities/Bulli.ts; the collision circles are
// r = width/2 - 0.1 and c = length/2 - r.

import { DEG } from './constants.js';
import type { AssistProfile, CarClassId, VehicleParams } from './types.js';

export const CAR_CLASS_IDS: readonly CarClassId[] = ['bulli', 'pickup', 'sport', 'beetle', 'jeep'];

export interface AssistSettings {
    counterSteer: number;     // K_CS
    spinGuardAngle: number;   // β0 (rad)
}

export const ASSIST_PROFILES: Record<AssistProfile, AssistSettings> = {
    standard: { counterSteer: 0.50, spinGuardAngle: 35 * DEG },
    touch: { counterSteer: 0.72, spinGuardAngle: 31 * DEG }
};

// Everything except the assist values, which come from the profile, and
// the contact mass, which applyModifiers derives from mass
export type ClassParams = Omit<VehicleParams, 'counterSteer' | 'spinGuardAngle' | 'contactMass'>;

function carClass(p: Omit<ClassParams, 'massRatioCap' | 'restitutionWall'>): ClassParams {
    return { ...p, massRatioCap: 1.8, restitutionWall: 0.15 };
}

export const VEHICLE_CLASSES: Record<CarClassId, ClassParams> = {
    // Balanced, playful rear-engine bus with plush classic torsion-bar lean
    bulli: carClass({
        mass: 1500, wheelbase: 2.4, cgFront: 0.55, cgHeight: 0.9, yawRadius: 1.35, drive: 'rear',
        topSpeed: 50, accel: 8.5, brakeDecel: 20,
        gripFront: 2.1, gripRear: 2.2, aeroGrip: 0.25,
        slipPeakFront: 7 * DEG, slipPeakRear: 6 * DEG, slideFront: 0.92, slideRear: 0.80,
        handbrakeGrip: 0.45, steerLock: 32 * DEG, steerFalloff: 16, driftFill: 1.0,
        offroadGrip: 0.90, offroadDrag: 0.8,
        suspFreq: 1.85, suspDamping: 0.78, suspTravel: 0.27, rollGain: 1.25, pitchGain: 1.20,
        trackWidth: 1.37, wheelRadius: 0.34,
        colliderRadius: 1.3, colliderOffset: 0.7
    }),
    // Heavy and stable workhorse, composed utility damping, pushes the most
    pickup: carClass({
        mass: 2000, wheelbase: 3.2, cgFront: 0.45, cgHeight: 0.8, yawRadius: 1.6, drive: 'rear',
        topSpeed: 47, accel: 8.0, brakeDecel: 18,
        gripFront: 2.0, gripRear: 2.3, aeroGrip: 0.20,
        slipPeakFront: 7.5 * DEG, slipPeakRear: 6 * DEG, slideFront: 0.92, slideRear: 0.85,
        handbrakeGrip: 0.50, steerLock: 30 * DEG, steerFalloff: 16, driftFill: 0.9,
        offroadGrip: 0.92, offroadDrag: 0.6,
        suspFreq: 2.05, suspDamping: 0.86, suspTravel: 0.26, rollGain: 1.00, pitchGain: 0.95,
        trackWidth: 1.37, wheelRadius: 0.34,
        colliderRadius: 1.4, colliderOffset: 1.1
    }),
    // Fast, stiff and planted Porsche 356 race chassis, drifts deep
    sport: carClass({
        mass: 1200, wheelbase: 2.8, cgFront: 0.52, cgHeight: 0.5, yawRadius: 1.3, drive: 'rear',
        topSpeed: 55, accel: 10.5, brakeDecel: 24,
        gripFront: 2.5, gripRear: 2.6, aeroGrip: 0.35,
        slipPeakFront: 6 * DEG, slipPeakRear: 5.5 * DEG, slideFront: 0.92, slideRear: 0.80,
        handbrakeGrip: 0.42, steerLock: 31 * DEG, steerFalloff: 17, driftFill: 1.0,
        offroadGrip: 0.85, offroadDrag: 1.0,
        suspFreq: 2.55, suspDamping: 0.92, suspTravel: 0.18, rollGain: 0.68, pitchGain: 0.70,
        trackWidth: 1.29, wheelRadius: 0.32,
        colliderRadius: 1.2, colliderOffset: 1.05
    }),
    // Light, nimble and lively rally bug, quick acceleration and playful tail
    beetle: carClass({
        mass: 900, wheelbase: 2.0, cgFront: 0.58, cgHeight: 0.6, yawRadius: 1.05, drive: 'rear',
        topSpeed: 48, accel: 11.0, brakeDecel: 21,
        gripFront: 2.3, gripRear: 2.3, aeroGrip: 0.25,
        slipPeakFront: 7 * DEG, slipPeakRear: 6 * DEG, slideFront: 0.92, slideRear: 0.75,
        handbrakeGrip: 0.42, steerLock: 34 * DEG, steerFalloff: 15, driftFill: 1.15,
        offroadGrip: 0.90, offroadDrag: 0.8,
        suspFreq: 2.15, suspDamping: 0.76, suspTravel: 0.23, rollGain: 0.95, pitchGain: 1.05,
        trackWidth: 1.3, wheelRadius: 0.33,
        colliderRadius: 1.1, colliderOffset: 0.65
    }),
    // All-wheel drive Typ 181, long-travel desert-runner suspension, unfazed off-road
    jeep: carClass({
        mass: 1750, wheelbase: 2.8, cgFront: 0.48, cgHeight: 0.9, yawRadius: 1.4, drive: 'all',
        topSpeed: 49, accel: 9.5, brakeDecel: 19,
        gripFront: 2.1, gripRear: 2.2, aeroGrip: 0.20,
        slipPeakFront: 9 * DEG, slipPeakRear: 8 * DEG, slideFront: 0.94, slideRear: 0.85,
        handbrakeGrip: 0.50, steerLock: 32 * DEG, steerFalloff: 16, driftFill: 0.9,
        offroadGrip: 1.00, offroadDrag: 0.2,
        suspFreq: 1.70, suspDamping: 0.84, suspTravel: 0.34, rollGain: 1.15, pitchGain: 1.12,
        trackWidth: 1.35, wheelRadius: 0.35,
        colliderRadius: 1.4, colliderOffset: 0.7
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
