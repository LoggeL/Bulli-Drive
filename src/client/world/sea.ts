import * as THREE from 'three';
import type { Heightfield } from '../../shared/map/heightfield.js';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { HEIGHT_GLSL, heightTexture, heightUniforms } from './heightMap.js';
import { patchWorldMaterial } from './materials.js';
import { SEA_COLOR, SEA_DECL, SEA_NORMAL, seaWaves } from './seaGlsl.js';
import { groundUnderDecks } from './terrain.js';
import { worldTexture } from './textures.js';

// The Pacific (docs/phase-3-design.md 7): a plane at the water level out to
// the horizon, one draw call. Its shader (seaGlsl.ts) reads the depth of the
// ground under every pixel from the baked heights (R16UI, texelFetch and the
// bilinear formula of heightAt, so no float filtering is needed on iOS) for
// the colour, the transparency of the shallows and the surf along the
// beach. Software WebGL gets a plain opaque plane: the terrain
// cuts the coast line into it through the depth test.

export const SEA_EXTENT = 16_000;

// Main direction of the waves (towards the coast in the east), their
// height, strength of the surf
const COAST_WAVES = new THREE.Vector4(0.94, 0.34, 1, 1);
const FJORD_WAVES = new THREE.Vector4(0.94, 0.34, 0.6, 0.35);

export function createSea(hf: Heightfield, tier: RenderTier, atmosphere?: MapAtmosphereSpec): THREE.Mesh {
    const geometry = new THREE.PlaneGeometry(SEA_EXTENT, SEA_EXTENT, 1, 1).rotateX(-Math.PI / 2);
    geometry.translate(0, hf.spec.waterLevel, 0);
    const shallowColor = atmosphere && atmosphere.biome !== 'coastal'
        ? new THREE.Color(atmosphere.waterColor)
        : new THREE.Color(0.034, 0.118, 0.106);
    const deepColor = atmosphere && atmosphere.biome !== 'coastal'
        ? new THREE.Color(atmosphere.waterDeepColor)
        : new THREE.Color(0.0075, 0.033, 0.045);
    let material: THREE.Material;
    let hTex: THREE.DataTexture | null = null;
    if (tier === 'software') {
        const lambertColor = atmosphere && atmosphere.biome !== 'coastal'
            ? new THREE.Color(atmosphere.waterColor).lerp(new THREE.Color(atmosphere.waterDeepColor), 0.35)
            : new THREE.Color(0.05, 0.19, 0.21);
        material = patchWorldMaterial(new THREE.MeshLambertMaterial({ color: lambertColor }), {});
    } else {
        const seabed = groundUnderDecks(hf);
        hTex = heightTexture(seabed);
        const standard = new THREE.MeshStandardMaterial({ roughness: 0.1, metalness: 0, envMapIntensity: 1, transparent: true });
        material = patchWorldMaterial(standard, {
            uniforms: {
                ...heightUniforms(hTex, seabed),
                tFoam: { value: worldTexture('generated/sea_foam') },
                uSeaShallow: { value: shallowColor },
                uSeaDeep: { value: deepColor },
                uSeaWaves: { value: !atmosphere || atmosphere.biome === 'coastal' ? COAST_WAVES : FJORD_WAVES }
            },
            decl: HEIGHT_GLSL + SEA_DECL(seaWaves(tier === 'mobile')),
            color: SEA_COLOR,
            rough: 'roughnessFactor = mix( clamp( seaRough, 0.05, 1.0 ), 0.7, seaFoam );',
            normal: SEA_NORMAL
        });
    }
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'sea';
    if (hTex) mesh.userData.heightTexture = hTex;
    mesh.receiveShadow = tier !== 'software';
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    // After the opaque world (it is see-through in the shallows)
    mesh.renderOrder = 2;
    return mesh;
}

// ---- Foam round piles and rocks ----

export interface WaterPost {
    x: number;
    z: number;
    radius: number;
}

/** Where a model stands in water of this height (in its own frame): middle and radius of every separate cut. */
export function postsAt(positions: ArrayLike<number>, index: ArrayLike<number>, level: number): WaterPost[] {
    let posts: { x0: number; x1: number; z0: number; z1: number }[] = [];
    // Points within 0.45 m belong to one post; one may join two so far apart
    const cut = (x: number, z: number) => {
        const post = { x0: x, x1: x, z0: z, z1: z };
        posts = posts.filter(p => {
            if (x <= p.x0 - 0.45 || x >= p.x1 + 0.45 || z <= p.z0 - 0.45 || z >= p.z1 + 0.45) return true;
            post.x0 = Math.min(post.x0, p.x0);
            post.x1 = Math.max(post.x1, p.x1);
            post.z0 = Math.min(post.z0, p.z0);
            post.z1 = Math.max(post.z1, p.z1);
            return false;
        });
        posts.push(post);
    };
    for (let t = 0; t < index.length; t += 3) {
        for (let e = 0; e < 3; e++) {
            const a = index[t + e] * 3, b = index[t + (e + 1) % 3] * 3;
            const ya = positions[a + 1] - level, yb = positions[b + 1] - level;
            if (ya < 0 === yb < 0) continue;
            const s = ya / (ya - yb);
            cut(positions[a] + (positions[b] - positions[a]) * s, positions[a + 2] + (positions[b + 2] - positions[a + 2]) * s);
        }
    }
    return posts.map(p => ({ x: (p.x0 + p.x1) / 2, z: (p.z0 + p.z1) / 2, radius: Math.max(p.x1 - p.x0, p.z1 - p.z0) / 2 }));
}

/** A collar of foam on the water round a post of radius 1 (scaled per instance): drawn after the sea. */
export function postFoamGeometry(): THREE.BufferGeometry {
    return new THREE.RingGeometry(0.8, 8, 20, 1).rotateX(-Math.PI / 2);
}

export function createPostFoamMaterial(): THREE.Material {
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0, envMapIntensity: 0.7, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
    return patchWorldMaterial(material, {
        uniforms: { tFoam: { value: worldTexture('generated/sea_foam') } },
        vertexDecl: 'varying vec3 vPost;',
        // Radius in posts, and where in the swell
        vertex: 'vPost = vec3( position.xz, uTime * 1.3 + instanceMatrix[ 3 ].x * 0.35 + instanceMatrix[ 3 ].z * 0.1 );',
        decl: 'varying vec3 vPost;\nuniform sampler2D tFoam;',
        color: /* glsl */`
	{
		float r = length( vPost.xy );
		float swell = 0.5 + 0.5 * sin( vPost.z );
		// A tight collar, and a wake on the side the waves run to
		float lee = 0.5 + 0.5 * vPost.x / max( r, 0.01 );
		float reach = 2.2 + 1.3 * swell + 3.8 * lee * lee;
		float density = ( 1.0 - smoothstep( 1.0, reach, r ) ) * ( 0.75 + 0.35 * swell );
		vec2 lace = texture2D( tFoam, vWPos.xz / 1.9 - uTime * vec2( 0.05, 0.01 ) ).rg;
		float soft = clamp( length( vWPos - cameraPosition ) / 90.0, 0.2, 1.0 );
		diffuseColor.rgb = vec3( 0.74, 0.77, 0.76 );
		diffuseColor.a = clamp( ( lace.r - 1.0 + density ) / soft + 0.5 * density, 0.0, 1.0 ) * smoothstep( 0.0, 0.1, density ) * lace.g;
	}`,
        normal: 'normal = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );'
    });
}
