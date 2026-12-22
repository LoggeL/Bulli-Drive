import * as THREE from 'three';
import type { RewardEffect } from '../../shared/map/discoverySchema.js';
import { createPuff, puffPool, resetPuff, SPRITE } from './puffs.js';

// The bursts of the game rules (coins, hits, explosions, discoveries, boost)
// and the smoke of a damaged car, on the sprite pool of puffs.ts. What the
// tyres and the engine give off is in tyreEffects.ts.

const REWARD_PALETTES: Record<RewardEffect, readonly number[]> = {
    sparks: [0xFF6A24, 0xFFB703, 0xFFE699, 0xFFFFFF],
    confetti: [0xFF4D6D, 0x22D3EE, 0xFACC15, 0x4ADE80, 0xA855F7],
    bubbles: [0x7DD3FC, 0xBAE6FD, 0xE0F2FE, 0x38BDF8],
    runes: [0xC084FC, 0x818CF8, 0xFDE047, 0x38BDF8],
    music: [0xF43F5E, 0xFB923C, 0xFACC15, 0xA855F7],
    laser: [0x22D3EE, 0x34D399, 0xEF4444, 0xFFFFFF],
    flash: [0xFFFFFF, 0xFEF08A, 0xFDE68A, 0xBAE6FD],
    shockwave: [0xFF6A24, 0x22D3EE, 0xFFFFFF, 0xFACC15]
};
const DRIFT_SPARK_PALETTES: Record<1 | 2 | 3, readonly number[]> = {
    1: [0x7DB8E8, 0xBFDDF2],
    2: [0xFF7B00, 0xFFB03A],
    3: [0xC98BF0, 0xFFF2C0]
};

const puff = createPuff();
const color = new THREE.Color();
const between = (a: number, b: number) => a + Math.random() * (b - a);

function tint(hex: number, scale = 1): void {
    color.setHex(hex);
    puff.r = color.r * scale;
    puff.g = color.g * scale;
    puff.b = color.b * scale;
}

/** Glowing bits flying off a point (coins, hits). spread and speed as multiples of a gentle burst. */
export function spawnParticles(x: number, y: number, z: number, hex: number, count: number, size = 0.4, spread = 1, speed = 0.5): void {
    const pool = puffPool();
    for (let i = 0; i < count; i++) {
        resetPuff(puff);
        puff.x = x; puff.y = y; puff.z = z;
        puff.vx = between(-1, 1) * (1 + spread * 1.4);
        puff.vz = between(-1, 1) * (1 + spread * 1.4);
        puff.vy = between(1, 3.2) * (0.6 + speed);
        puff.size = size * between(0.25, 0.45);
        puff.endSize = puff.size * 0.4;
        puff.life = between(0.45, 0.85);
        puff.alpha = 1;
        puff.sprite = SPRITE.dot;
        puff.glow = 0.75;
        puff.drag = 1.2;
        puff.gravity = 7;
        puff.streak = 0.02;
        puff.fadeIn = 0;
        tint(hex, 1.3);
        pool.add(puff);
    }
}

/** A car blows up: a flash, flames, dark smoke, bits in its colour. */
export function spawnExplosion(x: number, y: number, z: number, hex: number): void {
    const pool = puffPool();
    for (let i = 0; i < 12; i++) {
        const angle = Math.random() * Math.PI * 2, out = between(1, 5);
        resetPuff(puff);
        puff.x = x + Math.cos(angle) * 0.8;
        puff.y = y + between(0.5, 1.6);
        puff.z = z + Math.sin(angle) * 0.8;
        puff.vx = Math.cos(angle) * out;
        puff.vz = Math.sin(angle) * out;
        puff.vy = between(1.5, 4.5);
        puff.drag = 2.2;
        puff.gravity = -0.8;
        puff.spin = between(-1, 1);
        puff.sprite = i % 2 ? SPRITE.cloudA : SPRITE.cloudB;
        if (i < 5) {
            puff.size = 1.2; puff.endSize = 3.2; puff.life = between(0.3, 0.55); puff.alpha = 0.9; puff.glow = 0.85;
            tint(i % 2 ? 0xFF8A2A : 0xFFC46A, 2.2);
        } else {
            puff.size = 1.4; puff.endSize = 4.6; puff.life = between(1.4, 2.4); puff.alpha = 0.6;
            tint(0x34302C);
        }
        pool.add(puff);
    }
    spawnParticles(x, y + 1, z, hex, 10, 0.6, 3.5, 1.4);
    spawnParticles(x, y + 1, z, 0xFFB347, 12, 0.3, 4, 1.8);
}

/** Smoke of a damaged car: thin and light at first, thick and dark near its end. */
export function spawnDamageSmoke(x: number, y: number, z: number, health: number): void {
    const damage = 1 - health / 100;
    resetPuff(puff);
    puff.x = x + between(-0.5, 0.5);
    puff.y = y + 1.4;
    puff.z = z + between(-0.5, 0.5);
    puff.vx = between(-0.3, 0.3);
    puff.vz = between(-0.3, 0.3);
    puff.vy = between(1, 1.8);
    puff.drag = 1.1;
    puff.gravity = -0.5;
    puff.spin = between(-0.7, 0.7);
    puff.size = 0.4 + damage * 0.4;
    puff.endSize = 1.6 + damage * 1.6;
    puff.life = between(1.1, 1.8);
    puff.alpha = 0.18 + damage * 0.4;
    puff.fadeIn = 0.2;
    puff.sprite = Math.random() < 0.5 ? SPRITE.cloudA : SPRITE.cloudB;
    const grey = 0.55 - damage * 0.5;
    puff.r = grey; puff.g = grey * 0.98; puff.b = grey * 0.95;
    puffPool().add(puff);
}

/** The boost's flame at the exhaust (world position and heading), one tongue per call. */
export function spawnBoostFlame(x: number, y: number, z: number, yaw: number, vx: number, vz: number): void {
    const fx = Math.sin(yaw), fz = Math.cos(yaw), out = between(3, 6);
    resetPuff(puff);
    puff.x = x; puff.y = y; puff.z = z;
    puff.vx = vx * 0.85 - fx * out + between(-0.4, 0.4);
    puff.vz = vz * 0.85 - fz * out + between(-0.4, 0.4);
    puff.vy = between(0, 0.6);
    puff.drag = 1.5;
    puff.size = 0.2;
    puff.endSize = 0.5;
    puff.life = between(0.1, 0.2);
    puff.alpha = 0.85;
    puff.glow = 1;
    puff.fadeIn = 0;
    puff.sprite = SPRITE.cloudA;
    puff.spin = between(-4, 4);
    tint(Math.random() < 0.35 ? 0x7DA8FF : 0xFF9A3C, 1.8);
    puffPool().add(puff);
}

/** Celebratory themed burst fired on unlocking a discovery POI. */
export function spawnDiscoveryBurst(x: number, y: number, z: number, effect: RewardEffect = 'sparks'): void {
    const pool = puffPool();
    const palette = REWARD_PALETTES[effect] ?? REWARD_PALETTES.sparks;
    const count = effect === 'shockwave' || effect === 'confetti' ? 36 : 28;
    const ring = effect === 'shockwave';
    const floaty = effect === 'bubbles' || effect === 'confetti';
    for (let i = 0; i < count; i++) {
        const angle = ring ? (i / count) * Math.PI * 2 : Math.random() * Math.PI * 2;
        const out = ring ? between(10, 13) : between(2.5, 8);
        resetPuff(puff);
        puff.x = x + Math.cos(angle) * (ring ? 1.2 : 0.5);
        puff.y = y + Math.random() * 0.8;
        puff.z = z + Math.sin(angle) * (ring ? 1.2 : 0.5);
        puff.vx = Math.cos(angle) * out;
        puff.vz = Math.sin(angle) * out;
        puff.vy = ring ? between(1, 3) : between(3, 8);
        puff.drag = 1.6;
        puff.gravity = floaty ? 1.2 : 6;
        puff.life = floaty ? between(1.3, 2.2) : between(0.8, 1.4);
        puff.size = effect === 'flash' ? between(0.5, 0.9) : between(0.18, 0.4);
        puff.endSize = effect === 'bubbles' || effect === 'flash' ? puff.size * 2 : puff.size * 0.4;
        puff.alpha = 1;
        puff.glow = effect === 'confetti' ? 0.2 : 0.8;
        puff.sprite = effect === 'bubbles' ? SPRITE.ring : SPRITE.dot;
        puff.fadeIn = 0;
        tint(palette[i % palette.length], 1.3);
        pool.add(puff);
    }
}

/** Speed surge when crossing a boost pad. */
export function spawnBoostPadBurst(x: number, y: number, z: number, yaw: number): void {
    const pool = puffPool();
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const colors = [0x22D3EE, 0x38BDF8, 0xFF6A24, 0xFFFFFF];
    for (let i = 0; i < 18; i++) {
        const lateral = between(-1.1, 1.1), back = between(1.4, 2.8), out = between(12, 24);
        resetPuff(puff);
        puff.x = x - fx * back + fz * lateral;
        puff.y = y + between(0.3, 0.8);
        puff.z = z - fz * back - fx * lateral;
        puff.vx = -fx * out;
        puff.vz = -fz * out;
        puff.vy = between(1, 4);
        puff.drag = 2;
        puff.gravity = 4;
        puff.life = between(0.35, 0.6);
        puff.size = between(0.1, 0.22);
        puff.endSize = 0.05;
        puff.alpha = 1;
        puff.glow = 0.9;
        puff.streak = 0.04;
        puff.sprite = SPRITE.dot;
        puff.fadeIn = 0;
        tint(colors[i % colors.length], 1.4);
        pool.add(puff);
    }
}

/** The charge of a drift at a rear wheel: a few small sparks in the tier's colour. */
export function spawnDriftSparks(x: number, y: number, z: number, yaw: number, tier: 1 | 2 | 3): void {
    const palette = DRIFT_SPARK_PALETTES[tier];
    const out = between(3, 5 + tier * 2);
    resetPuff(puff);
    puff.x = x + between(-0.1, 0.1);
    puff.y = y + 0.08;
    puff.z = z + between(-0.1, 0.1);
    puff.vx = -Math.sin(yaw) * out + between(-1.5, 1.5);
    puff.vz = -Math.cos(yaw) * out + between(-1.5, 1.5);
    puff.vy = between(1, 2.4 + tier * 0.4);
    puff.drag = 0.8;
    puff.gravity = 9.8;
    puff.ground = y;
    puff.bounce = 0.4;
    puff.life = between(0.25, 0.5);
    puff.size = 0.05 + tier * 0.012;
    puff.endSize = 0.02;
    puff.streak = 0.035;
    puff.alpha = 1;
    puff.glow = 1;
    puff.fadeIn = 0;
    puff.sprite = SPRITE.dot;
    tint(palette[Math.floor(Math.random() * palette.length)], 2.2);
    puffPool().add(puff);
}
