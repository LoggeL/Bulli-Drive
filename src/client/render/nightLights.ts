import * as THREE from 'three';
import type { RenderTier } from '../effects/renderQuality.js';
import { WORLD_UNIFORMS } from './look.js';
import { activePost } from './post/sceneTarget.js';

// Street lamps and headlights after dusk.
//
// A town has hundreds of lamps, a program only so many lights: the nearest
// few and the beams of the nearest cars are real lights in every lit
// material (a loop patched into three's light chunk, skipped by day), the
// rest are pools of light drawn onto the street and glows at the lanterns.
// Real light and pool blend over with the distance, so nothing pops.
//
// The software tier has none of it: the moon and the lit windows have to do.

export const NIGHT = {
    lamps: { desktop: 8, mobile: 3, software: 0 } as Record<RenderTier, number>,
    beams: { desktop: 4, mobile: 1, software: 0 } as Record<RenderTier, number>,
    // Light under a lamp 4.8 m up (irradiance) and its color: warm white
    lampLight: 2.6,
    lampColor: [1, 0.74, 0.46] as const,
    lampReach: 24,
    // Low beams: light in the middle of the beam close to the car
    beamLight: 9,
    // The own car's stand out more: its light is what the player drives by,
    // and its nearest, brightest part is hidden behind the car
    ownBeam: 2,
    beamColor: [1, 0.93, 0.82] as const,
    beamReach: 60,
    // Pools and glows are drawn up to here (m)
    sight: { desktop: 1400, mobile: 260, software: 0 } as Record<RenderTier, number>,
    glows: 420,
    poolRadius: 8.5
};

/** A lamp's lantern in the world. */
export interface StreetLight {
    x: number;
    y: number;
    z: number;
    /** Height of the lantern above the street (m) */
    height: number;
}

/** What drives with its lights on; null entries of `lights` are cars that are not shown. */
export interface HeadlightCar {
    group: THREE.Object3D;
    bodyGroup?: THREE.Object3D;
    footprint?: [number, number];
}

const LAMP_SLOTS = Math.max(...Object.values(NIGHT.lamps));
const BEAM_SLOTS = Math.max(...Object.values(NIGHT.beams));

// Shared by every lit program (three hands typed arrays on as they are):
// (lamps on 0..1, number of lamps, number of beams, the sky as bright as it
// looks against its light on the ground, see patchMirrorLight)
const NIGHT_STATE = new Float32Array([0, 0, 0, 1]);
// View space position and strength
const LAMP_AT = new Float32Array(LAMP_SLOTS * 4);
// View space position and strength, forward axis, up axis
const BEAM_AT = new Float32Array(BEAM_SLOTS * 4);
const BEAM_TO = new Float32Array(BEAM_SLOTS * 3);
const BEAM_UP = new Float32Array(BEAM_SLOTS * 3);
export const NIGHT_UNIFORMS = {
    bulliNight: { value: NIGHT_STATE },
    bulliLampAt: { value: LAMP_AT },
    bulliBeamAt: { value: BEAM_AT },
    bulliBeamTo: { value: BEAM_TO },
    bulliBeamUp: { value: BEAM_UP }
};

const MARKER = '// bulli: night lights';
const vec3 = (rgb: readonly number[], scale = 1) => `vec3( ${rgb.map(c => (c * scale).toFixed(4)).join(', ')} )`;
const LIT_SHADERS = ['standard', 'physical', 'lambert', 'phong', 'toon'] as const;

/** For shader code that reads bulliNight; may appear more than once in a program. */
export const NIGHT_DECLARATION = `#ifndef BULLI_NIGHT
#define BULLI_NIGHT
uniform vec4 bulliNight;
#endif`;

/** What a mirrored direction (its height `up`) is worth of the environment map. */
export const SKY_WEIGHT = `#ifndef BULLI_SKY_WEIGHT
#define BULLI_SKY_WEIGHT
float bulliSkyWeight( float up, float roughness ) {
	return mix( 1.0, mix( bulliNight.w, 1.0, smoothstep( 0.2, 0.65, roughness ) ), smoothstep( -0.06, 0.04, up ) );
}
#endif`;

/**
 * The environment map holds the sky as it lights the ground, at dusk several
 * times brighter than it looks (daylight.ts DAYLIGHT.aperture). Whatever
 * mirrors it - water, windows, lacquer, chrome - must not outshine the sky
 * right beside it. The ground below the horizon is in the map as it is drawn.
 */
function patchMirrorLight(chunks: Record<string, string>): void {
    const read = 'return envMapColor.rgb * envMapIntensity;';
    const chunk = chunks.envmap_physical_pars_fragment;
    if (!chunk.includes(read)) {
        console.warn('nightLights: reflection chunk changed, mirrors show the sky too bright at dusk');
        return;
    }
    chunks.envmap_physical_pars_fragment = `${NIGHT_DECLARATION}\n${SKY_WEIGHT}\n${chunk.replace(
        read, 'return envMapColor.rgb * ( envMapIntensity * bulliSkyWeight( reflectVec.y, roughness ) );'
    )}`;
}

/** Patches the lamps and beams into three's light chunks, before any material compiles. */
export function patchNightLights(tier: RenderTier): boolean {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.lights_fragment_end.includes(MARKER)) return true;
    // Also without lights: the car materials read bulliNight
    for (const name of LIT_SHADERS) Object.assign(THREE.ShaderLib[name].uniforms, NIGHT_UNIFORMS);
    const lamps = NIGHT.lamps[tier], beams = NIGHT.beams[tier];
    chunks.lights_pars_begin = `${NIGHT_DECLARATION}\n${chunks.lights_pars_begin}`;
    patchMirrorLight(chunks);
    if (!lamps) {
        chunks.lights_fragment_end = `${MARKER} (none)\n${chunks.lights_fragment_end}`;
        return true;
    }
    if (!chunks.lights_fragment_begin.includes('RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight )')) {
        console.warn('nightLights: light chunk changed, no street lamps and headlights');
        return false;
    }
    // Arrays are declared at their full size: shorter ones would be cut off
    // by the uniform upload, which hands over the whole typed array
    chunks.lights_pars_begin = /* glsl */`uniform vec4 bulliLampAt[ ${LAMP_SLOTS} ];
uniform vec4 bulliBeamAt[ ${BEAM_SLOTS} ];
uniform vec3 bulliBeamTo[ ${BEAM_SLOTS} ];
uniform vec3 bulliBeamUp[ ${BEAM_SLOTS} ];
${chunks.lights_pars_begin}`;
    chunks.lights_fragment_end = /* glsl */`${MARKER}
if ( bulliNight.x > 0.0 ) {
	IncidentLight bulliLight;
	bulliLight.visible = true;
	for ( int bi = 0; bi < ${lamps}; bi ++ ) {
		if ( float( bi ) >= bulliNight.y ) break;
		vec3 bulliTo = bulliLampAt[ bi ].xyz - geometryPosition;
		float bulliD2 = dot( bulliTo, bulliTo );
		float bulliEdge = max( 1.0 - bulliD2 / ${(NIGHT.lampReach ** 2).toFixed(1)}, 0.0 );
		if ( bulliEdge <= 0.0 ) continue;
		bulliLight.direction = bulliTo * inversesqrt( bulliD2 );
		bulliLight.color = ${vec3(NIGHT.lampColor, NIGHT.lampLight * 24)} * ( bulliLampAt[ bi ].w * bulliNight.x * bulliEdge * bulliEdge / ( bulliD2 + 1.0 ) );
		RE_Direct( bulliLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
	for ( int bi = 0; bi < ${beams}; bi ++ ) {
		if ( float( bi ) >= bulliNight.z ) break;
		vec3 bulliFrom = geometryPosition - bulliBeamAt[ bi ].xyz;
		float bulliAhead = dot( bulliFrom, bulliBeamTo[ bi ] );
		if ( bulliAhead <= 0.0 || bulliAhead > ${NIGHT.beamReach.toFixed(1)} ) continue;
		// Low beam: wide to the sides, cut off above the horizon
		float bulliRise = dot( bulliFrom, bulliBeamUp[ bi ] );
		float bulliSide = length( bulliFrom - bulliBeamTo[ bi ] * bulliAhead - bulliBeamUp[ bi ] * bulliRise ) / ( bulliAhead + 0.6 );
		bulliRise = bulliRise / ( bulliAhead + 0.6 );
		float bulliBeam = ( 1.0 - smoothstep( 0.1, 0.52, bulliSide ) ) * smoothstep( -0.75, -0.12, bulliRise ) * ( 1.0 - smoothstep( 0.0, 0.16, bulliRise ) * 0.93 );
		if ( bulliBeam <= 0.0 ) continue;
		float bulliEdge = 1.0 - bulliAhead / ${NIGHT.beamReach.toFixed(1)};
		// The road lies almost along the beam; real lamps make up for it with
		// a hot spot far ahead, here the light comes a little more from above
		bulliLight.direction = normalize( bulliBeamUp[ bi ] * 0.4 - normalize( bulliFrom ) );
		bulliLight.color = ${vec3(NIGHT.beamColor, NIGHT.beamLight)} * ( bulliBeamAt[ bi ].w * bulliNight.x * bulliBeam * bulliEdge * ( 0.25 + 0.75 * smoothstep( 0.5, 9.0, bulliAhead ) ) / ( 1.0 + bulliAhead * bulliAhead * 0.0028 ) );
		RE_Direct( bulliLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	}
}
${chunks.lights_fragment_end}`;
    return true;
}

/**
 * The nearest lamps with their share of real light: 1 close by, 0 where the
 * next lamp in line would have to take the place, so a lamp that joins or
 * leaves the set is dark at that moment. `out`: indices, `weight` per lamp.
 */
export function nearestLamps(lamps: readonly StreetLight[], x: number, z: number, count: number, out: number[], weight: Float32Array): void {
    out.length = 0;
    weight.fill(0);
    if (!count) return;
    const distance = (i: number) => (lamps[i].x - x) ** 2 + (lamps[i].z - z) ** 2;
    // One more than needed: where it stands the set ends
    for (let i = 0; i < lamps.length; i++) {
        const d = distance(i);
        if (out.length > count && d >= distance(out[count])) continue;
        let at = Math.min(out.length, count);
        while (at > 0 && distance(out[at - 1]) > d) {
            out[at] = out[at - 1];
            at--;
        }
        out[at] = i;
    }
    const end = out.length > count ? Math.sqrt(distance(out[count])) : Infinity;
    out.length = Math.min(out.length, count);
    for (const i of out) weight[i] = Math.min(1, Math.max(0, (end - Math.sqrt(distance(i))) / 14));
}

const _matrix = new THREE.Matrix4();
const _color = new THREE.Color();
const _v = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _up = new THREE.Vector3();
const _quaternion = new THREE.Quaternion();
const _scale = new THREE.Vector3();

export class NightLights {
    private lamps: readonly StreetLight[] = [];
    private weight = new Float32Array(0);
    private readonly nearest: number[] = [];
    private readonly beams: { at: THREE.Vector3; to: THREE.Vector3; up: THREE.Vector3; strength: number }[] = [];
    private beamCount = 0;
    // The canvas adds display values, the HDR target linear light: less is
    // enough there for the same picture
    private readonly gain = { value: 1 };
    private readonly pools: THREE.InstancedMesh | null = null;
    private readonly glows: THREE.InstancedMesh | null = null;

    constructor(scene: THREE.Scene, private readonly tier: RenderTier) {
        for (let i = 0; i < NIGHT.beams[tier]; i++) {
            this.beams.push({ at: new THREE.Vector3(), to: new THREE.Vector3(), up: new THREE.Vector3(), strength: 0 });
        }
        if (!NIGHT.sight[tier]) return;
        // Light on the street adds to what the street sends back already
        const sprite = (billboard: boolean) => new THREE.ShaderMaterial({
            defines: billboard ? { BILLBOARD: '' } : {},
            uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), ...WORLD_UNIFORMS, uGain: this.gain },
            vertexShader: SPRITE_VERTEX,
            fragmentShader: SPRITE_FRAGMENT,
            transparent: true, depthWrite: false, fog: true,
            blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
            polygonOffset: !billboard, polygonOffsetFactor: -4, polygonOffsetUnits: -40
        });
        const instanced = (name: string, geometry: THREE.BufferGeometry, material: THREE.ShaderMaterial) => {
            const mesh = new THREE.InstancedMesh(geometry, material, NIGHT.glows);
            mesh.name = name;
            mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            mesh.setColorAt(0, _color.set(0xffffff));
            mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
            mesh.count = 0;
            mesh.frustumCulled = false;
            mesh.visible = false;
            scene.add(mesh);
            return mesh;
        };
        this.pools = instanced('lamp-pools', new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2), sprite(false));
        this.glows = instanced('lamp-glows', new THREE.PlaneGeometry(2, 2), sprite(true));
        this.glows.renderOrder = 5;
        // View space needs the camera the frame is drawn with
        const { onBeforeRender } = scene;
        scene.onBeforeRender = (...args) => {
            onBeforeRender.apply(scene, args);
            this.toView(args[2]);
        };
    }

    /** The street lights of the map. */
    setLamps(lamps: readonly StreetLight[]): void {
        this.lamps = lamps;
        this.weight = new Float32Array(lamps.length);
    }

    /** Per frame: which lamps and beams count around `focus`, seen from `camera`. */
    update(camera: THREE.Camera, focus: THREE.Vector3, cars: Iterable<HeadlightCar>): void {
        const on = WORLD_UNIFORMS.uLamps.value;
        NIGHT_STATE[0] = on;
        NIGHT_STATE[3] = 1 / WORLD_UNIFORMS.uShade.value;
        if (this.pools) this.pools.visible = this.glows!.visible = on > 0;
        this.nearest.length = this.beamCount = 0;
        if (on <= 0) return;
        this.gain.value = activePost() ? 1 : 0.35;
        nearestLamps(this.lamps, focus.x, focus.z, NIGHT.lamps[this.tier], this.nearest, this.weight);
        this.aimBeams(focus, cars);
        this.placeSprites(camera, on);
    }

    private aimBeams(focus: THREE.Vector3, cars: Iterable<HeadlightCar>): void {
        const { beams } = this;
        for (const car of cars) {
            const { group, bodyGroup } = car;
            if (!group?.visible || bodyGroup?.visible === false) continue;
            const d = group.position.distanceTo(focus);
            if (d > 90) continue;
            // Insertion by distance: the own car is always first
            let slot = this.beamCount;
            while (slot > 0 && beams[slot - 1].at.distanceTo(focus) > d) slot--;
            if (slot >= beams.length) continue;
            if (this.beamCount < beams.length) this.beamCount++;
            const beam = beams[this.beamCount - 1];
            for (let i = this.beamCount - 1; i > slot; i--) beams[i] = beams[i - 1];
            beams[slot] = beam;
            (bodyGroup ?? group).getWorldQuaternion(_quaternion);
            beam.to.set(0, -0.045, 1).normalize().applyQuaternion(_quaternion);
            beam.up.set(0, 1, 0.045).normalize().applyQuaternion(_quaternion);
            const front = (car.footprint?.[1] ?? 4.2) / 2;
            beam.at.copy(group.position).addScaledVector(beam.to, front).addScaledVector(beam.up, 0.8);
            beam.strength = d < 1 ? NIGHT.ownBeam : Math.min(1, (90 - d) / 30);
        }
    }

    private placeSprites(camera: THREE.Camera, on: number): void {
        const { pools, glows, lamps, weight } = this;
        if (!pools || !glows) return;
        const sight = NIGHT.sight[this.tier];
        _v.setFromMatrixPosition(camera.matrixWorld);
        let count = 0;
        for (let i = 0; i < lamps.length && count < NIGHT.glows; i++) {
            const lamp = lamps[i];
            const d = Math.hypot(lamp.x - _v.x, lamp.z - _v.z);
            if (d > sight) continue;
            const fade = on * Math.min(1, (sight - d) / 60);
            const radius = NIGHT.poolRadius * lamp.height / 4.8;
            _matrix.makeScale(radius, 1, radius).setPosition(lamp.x, lamp.y - lamp.height + 0.12, lamp.z);
            pools.setMatrixAt(count, _matrix);
            // Real light takes over from the pool nearby
            pools.setColorAt(count, _color.setRGB(...NIGHT.lampColor).multiplyScalar(0.1 * fade * (1 - weight[i])));
            // The glow grows with the distance: it stands for the lamp when
            // the lantern itself is smaller than a pixel
            const size = 0.55 + Math.min(d, 260) * 0.006;
            _matrix.makeScale(size, size, size).setPosition(lamp.x, lamp.y, lamp.z);
            glows.setMatrixAt(count, _matrix);
            glows.setColorAt(count, _color.setRGB(...NIGHT.lampColor).multiplyScalar((0.25 + Math.min(d, 200) * 0.004) * fade));
            count++;
        }
        for (const mesh of [pools, glows]) {
            mesh.count = count;
            mesh.instanceMatrix.needsUpdate = true;
            mesh.instanceColor!.needsUpdate = true;
        }
    }

    private toView(camera: THREE.Camera): void {
        const view = camera.matrixWorldInverse;
        NIGHT_STATE[1] = this.nearest.length;
        NIGHT_STATE[2] = this.beamCount;
        if (NIGHT_STATE[0] <= 0) return;
        this.nearest.forEach((index, i) => {
            const { x, y, z } = this.lamps[index];
            _v.set(x, y, z).applyMatrix4(view).toArray(LAMP_AT, i * 4);
            LAMP_AT[i * 4 + 3] = this.weight[index];
        });
        for (let i = 0; i < this.beamCount; i++) {
            const beam = this.beams[i];
            _v.copy(beam.at).applyMatrix4(view).toArray(BEAM_AT, i * 4);
            BEAM_AT[i * 4 + 3] = beam.strength;
            _forward.copy(beam.to).transformDirection(view).toArray(BEAM_TO, i * 3);
            _up.copy(beam.up).transformDirection(view).toArray(BEAM_UP, i * 3);
        }
    }
}

const SPRITE_VERTEX = /* glsl */`
varying vec2 vAt;
varying vec3 vGlow;
#include <fog_pars_vertex>
void main() {
	vAt = uv * 2.0 - 1.0;
	vGlow = instanceColor;
	#ifdef BILLBOARD
		vec4 mvPosition = modelViewMatrix * vec4( instanceMatrix[ 3 ].xyz, 1.0 );
		// Towards the viewer, in front of the lantern itself
		mvPosition.xyz += normalize( -mvPosition.xyz ) * 0.4;
		mvPosition.xy += position.xy * instanceMatrix[ 0 ][ 0 ];
	#else
		vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( position, 1.0 );
	#endif
	gl_Position = projectionMatrix * mvPosition;
	#include <fog_vertex>
}`;
const SPRITE_FRAGMENT = /* glsl */`
varying vec2 vAt;
varying vec3 vGlow;
uniform float uGain;
#include <fog_pars_fragment>
void main() {
	float r2 = dot( vAt, vAt );
	if ( r2 >= 1.0 ) discard;
	#ifdef BILLBOARD
		float shape = pow( 1.0 - sqrt( r2 ), 3.0 );
	#else
		// Light of a point above a plane, cut off softly at the rim
		float shape = pow( 1.0 / ( 1.0 + r2 * 3.0 ), 1.5 ) * ( 1.0 - r2 ) * ( 1.0 - r2 );
	#endif
	vec3 glow = vGlow * shape * uGain;
	#ifdef USE_FOG
		// Haze dims it; the haze itself is already in the picture behind
		glow *= 1.0 - bulliFogAmount( vFogWorldPosition );
	#endif
	gl_FragColor = vec4( glow, 0.0 );
	#include <colorspace_fragment>
}`;
