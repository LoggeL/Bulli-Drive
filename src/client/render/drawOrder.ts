// renderOrder of the solid things that have to come one after the other; all
// others stay at 0, in front of them. The contact shadow (lighting.ts) lies
// 10 cm above the ground and darkens what is drawn before it: the ground,
// but not the feet of the tyres (vehicle/GltfCarBody.ts).
export const DRAW_ORDER = { contactShadow: 1, car: 2 } as const;
