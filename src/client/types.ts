import * as THREE from 'three';

// Wire DTOs and message types live in src/shared/protocol.ts; this file only
// holds client-side types.

export interface RemotePlayer {
    id: string;
    group: THREE.Group;
    bodyGroup: THREE.Group;
    name: string;
    colorCode: number;
    health: number;
    nametag?: HTMLElement;
    healthBarFill?: HTMLElement;
    shieldMesh?: THREE.Mesh;
    powerups: { ghost: { active: boolean; timer: number }; shield: { active: boolean; timer: number } };
    // A car of the open world's traffic, not a player
    traffic?: boolean;
    updateNametag(): void;
    honk(): void;
    dispose(): void;
}

export interface Inputs {
    /** Forward/reverse request in the normalized range [-1, 1]. */
    throttle: number;
    /** Left/right steering request in the normalized range [-1, 1]. */
    steer: number;
    e: boolean;
    f: boolean;
}
