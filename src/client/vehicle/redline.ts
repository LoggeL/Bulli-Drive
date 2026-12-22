import type { CarClassId } from '../../shared/sim/types.js';

// Engine speed at the redline of a class (rpm), where the sim's params do not say
const REDLINE: Record<CarClassId, number> = { bulli: 5000, pickup: 4600, sport: 7000, beetle: 6000, jeep: 5200 };

/** The redline of a car (rpm), for its sound and its rev counter. */
export function redlineOf(classId: CarClassId, params: object): number {
    const own = (params as { redline?: number }).redline;
    return own && own > 0 ? own : REDLINE[classId];
}
