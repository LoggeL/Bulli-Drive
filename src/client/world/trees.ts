import * as THREE from 'three';
import type { RenderTier } from '../effects/renderQuality.js';
import { WORLD_UNIFORMS } from '../render/look.js';
import { limitShadowCasters, SHADOW_REACH } from './chunkedInstances.js';
import { patchWorldMaterial } from './materials.js';
import { whenWorldTextureLoaded, worldTexture } from './textures.js';
import { treeModel } from './treeModels.js';
import { TREE_SIZE, TREE_SPECIES, type TreeSpecies, type TreeSpot } from './treeSpecies.js';

// The trees of a map: a detailed model up close, a lighter one further out,
// and beyond that a card with a picture of the tree, baked at runtime from
// the same model out of eight directions with its normals, so it is lit
// like the model in any light. Each step fades into the next pixel by pixel
// over some metres of distance: nothing pops.
//
// One instanced draw per species and model, one for all the pictures. The
// instances are two vec4 each (place and size, looks); the lists are only
// written again when a tree changes its model or comes into view.

export interface TreeQuality {
    // Distances (m) at which the near model and the lighter model end (near
    // 0: phones have only the lighter one)
    near: number;
    mid: number;
    sight: number;
}

// Metres over which two models fade into each other
export const TREE_BLEND = 10;
export const IMPOSTOR_VIEWS = 8;
const IMPOSTOR_CELL: Record<RenderTier, number> = { desktop: 192, mobile: 128, software: 64 };

/** Which models a tree at distance d shows: bit 0 near, 1 mid, 2 picture; both during a blend. */
export function treeModelsAt(d: number, quality: TreeQuality, pictures: boolean): number {
    let bits = 0;
    if (d < quality.near) bits |= 1;
    if (d > quality.near - TREE_BLEND && (d < quality.mid || !pictures)) bits |= 2;
    if (pictures && d > quality.mid - TREE_BLEND && d < quality.sight) bits |= 4;
    return bits;
}

// Marks a model near enough to cast a shadow into the shadow map
const CASTS = 8;

// ---- Shaders ----

const TREE_VERTEX_DECL = /* glsl */`
uniform sampler2D uNoise;
attribute vec4 treeAt;
attribute vec4 treeLook;
uniform vec3 uEye;
// Start and end of the distances this model stands for (m)
uniform vec2 uRange;
varying float vTreeFade;`;

// 1 inside the model's range; at its borders the share of its pixels, the
// sign says which end (the next model takes the other pixels)
const TREE_FADE = /* glsl */`
		{
			float d = distance( treeAt.xz, uEye.xz );
			vTreeFade = d > uRange.y - ${TREE_BLEND.toFixed(1)} ? ( uRange.y - d ) / ${TREE_BLEND.toFixed(1)} : ( d < uRange.x ? -( d - uRange.x + ${TREE_BLEND.toFixed(1)} ) / ${TREE_BLEND.toFixed(1)} : 1.0 );
		}`;

const TREE_DITHER = /* glsl */`
		if ( vTreeFade < 1.0 ) {
			float dither = fract( 52.9829189 * fract( dot( floor( gl_FragCoord.xy ), vec2( 0.06711056, 0.00583715 ) ) ) );
			if ( vTreeFade >= 0.0 ? dither >= vTreeFade : dither < 1.0 + vTreeFade ) discard;
		}`;

const MODEL_VERTEX_DECL = `${TREE_VERTEX_DECL}
attribute vec3 color;
attribute vec2 sway;
varying vec4 vLeafTone;
varying vec3 vLeafUv;`;

const MODEL_VERTEX = /* glsl */`
	{
		${TREE_FADE}
		float slim = mix( 0.88, 1.1, fract( treeLook.y * 7.3 ) );
		vec3 local = position * vec3( slim, mix( 1.12, 0.9, fract( treeLook.y * 7.3 ) ), slim );
		// Gusts bend the whole tree a little, leaves flutter on their own
		float gust = textureLod( uNoise, treeAt.xz / 90.0 - vec2( uTime * 0.03, uTime * 0.02 ), 0.0 ).r;
		float reach = max( 0.0, position.y ) / 12.0;
		vec2 wind = vec2( 0.8, 0.6 ) * ( gust - 0.3 + 0.12 * sin( uTime * 1.1 + treeAt.x ) ) * 0.5 * reach * reach;
		float phase = dot( position, vec3( 1.7, 2.3, 1.1 ) ) + treeAt.x;
		local += normal * sway.x * ( 0.035 + 0.05 * gust ) * sin( uTime * 2.7 + phase );
		local.y += sway.x * 0.04 * sin( uTime * 1.9 + phase * 1.7 );
		float s = sin( treeLook.x ), c = cos( treeLook.x );
		local.xz = vec2( c * local.x + s * local.z, c * local.z - s * local.x );
		transformed = treeAt.xyz + local * treeAt.w + vec3( wind.x, 0.0, wind.y );
		vec3 treeNormal = vec3( c * normal.x + s * normal.z, normal.y, c * normal.z - s * normal.x );
		vNormal = normalize( normalMatrix * treeNormal );
		transformedNormal = vNormal;
		vec3 tint = mix( vec3( 0.82, 0.86, 0.8 ), vec3( 1.26, 1.12, 0.94 ), treeLook.y );
		vLeafTone = vec4( color * mix( tint, vec3( 1.0 ), sway.y ), sway.y );
		vLeafUv = vec3( uv, treeLook.z * smoothstep( 0.05, 0.75, normal.y + 0.25 * sin( phase * 3.0 ) ) );
	}`;

const LEAF_COLOR = (soft: boolean) => /* glsl */`
	{
		${TREE_DITHER}
		vec4 leaf = texture2D( tLeaves, vLeafUv.xy );
		${soft
        ? `leafAlpha = clamp( ( leaf.g - 0.5 ) / max( fwidth( leaf.g ), 1e-4 ) + 0.5, 0.0, 1.0 );
		if ( leafAlpha < 0.02 ) discard;`
        : 'if ( leaf.g < 0.5 ) discard;'}
		// Blue channel: young to old leaves, 1 for twigs and bark
		float twig = smoothstep( 0.82, 0.96, leaf.b ) * ( 1.0 - vLeafTone.w );
		vec3 tone = mix( vLeafTone.rgb, vLeafTone.rgb * vec3( 1.55, 1.3, 0.8 ), min( leaf.b, 0.8 ) * ( 1.0 - vLeafTone.w ) );
		tone = mix( tone, vec3( 0.13, 0.1, 0.075 ) * min( 1.0, vLeafTone.g * 9.0 ), twig );
		diffuseColor.rgb = tone * mix( leaf.r / 0.62, leaf.r / 0.52, vLeafTone.w );
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.78, 0.81, 0.85 ), 0.85 * smoothstep( 0.42, 0.75, vLeafUv.z * ( 0.45 + 0.8 * leaf.r ) ) );
		leafLit = 1.0 - vLeafTone.w;
		diffuseColor.a = leafAlpha;
	}`;

const LEAF_DECL = 'uniform sampler2D tLeaves;\nvarying vec4 vLeafTone;\nvarying vec3 vLeafUv;\nvarying float vTreeFade;\nfloat leafAlpha = 1.0;\nfloat leafLit = 1.0;';

// Light through the leaves: against the sun, and scattered into the shade
const LEAF_LIGHT = (normalName: string) => /* glsl */`
	{
		vec3 viewRay = normalize( vWPos - cameraPosition );
		float back = pow( max( dot( viewRay, uSunDir ), 0.0 ), 4.0 );
		float wrap = clamp( 0.55 - 0.55 * dot( ${normalName}, ( viewMatrix * vec4( uSunDir, 0.0 ) ).xyz ), 0.0, 1.0 );
		totalEmissiveRadiance += diffuseColor.rgb * uSunColor * leafLit * ( 0.3 * back + 0.09 * wrap ) * smoothstep( -0.05, 0.1, uSunDir.y );
	}`;

// ---- Pictures ----

const BAKE_VERTEX = /* glsl */`
attribute vec3 color;
attribute vec2 sway;
varying vec4 vLeafTone;
varying vec2 vLeafUv;
varying vec3 vN;
void main() {
	vLeafTone = vec4( color, sway.y );
	vLeafUv = uv;
	vN = normal;
	gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}`;
const BAKE_FRAGMENT = /* glsl */`
layout( location = 1 ) out highp vec4 outNormal;
uniform sampler2D tLeaves;
varying vec4 vLeafTone;
varying vec2 vLeafUv;
varying vec3 vN;
void main() {
	vec4 leaf = texture2D( tLeaves, vLeafUv );
	if ( leaf.g < 0.5 ) discard;
	float twig = smoothstep( 0.82, 0.96, leaf.b ) * ( 1.0 - vLeafTone.w );
	vec3 tone = mix( vLeafTone.rgb, vLeafTone.rgb * vec3( 1.55, 1.3, 0.8 ), min( leaf.b, 0.8 ) * ( 1.0 - vLeafTone.w ) );
	tone = mix( tone, vec3( 0.13, 0.1, 0.075 ) * min( 1.0, vLeafTone.g * 9.0 ), twig );
	tone *= mix( leaf.r / 0.62, leaf.r / 0.52, vLeafTone.w );
	// Square roots keep the dark tones in 8 bits
	gl_FragColor = vec4( sqrt( clamp( tone, 0.0, 1.0 ) ), 1.0 );
	outNormal = vec4( normalize( vN ) * 0.5 + 0.5, 1.0 );
}`;

// Half width and height (m, size 1) of the picture of a species
export function pictureFrame(species: TreeSpecies): { half: number; height: number } {
    const { radius, height } = TREE_SIZE[species];
    return { half: Math.max(radius * 1.32, height * 0.18), height: height * 1.12 };
}

function bakePictures(renderer: THREE.WebGLRenderer, models: ReadonlyMap<TreeSpecies, THREE.BufferGeometry>, target: THREE.WebGLRenderTarget, cell: number, leaves: THREE.Texture): void {
    const scene = new THREE.Scene();
    const material = new THREE.ShaderMaterial({ vertexShader: BAKE_VERTEX, fragmentShader: BAKE_FRAGMENT, uniforms: { tLeaves: { value: leaves } }, side: THREE.DoubleSide });
    const camera = new THREE.OrthographicCamera(-1, 1, 1, 0, 0.1, 200);
    const before = {
        target: renderer.getRenderTarget(), color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(),
        autoClear: renderer.autoClear, shadows: renderer.shadowMap.autoUpdate
    };
    renderer.shadowMap.autoUpdate = false;
    // Empty texels in the dark of a crown: the mip levels fade to it
    renderer.setClearColor(new THREE.Color().setRGB(0.27, 0.31, 0.2, THREE.LinearSRGBColorSpace), 0);
    renderer.setRenderTarget(target);
    renderer.clear();
    renderer.autoClear = false;
    let row = 0;
    for (const [species, geometry] of models) {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.frustumCulled = false;
        scene.clear();
        scene.add(mesh);
        const { half, height } = pictureFrame(species);
        camera.left = -half;
        camera.right = half;
        camera.bottom = -0.5 * height;
        camera.top = 0.5 * height;
        camera.updateProjectionMatrix();
        for (let view = 0; view < IMPOSTOR_VIEWS; view++) {
            const a = view / IMPOSTOR_VIEWS * Math.PI * 2;
            // Seen from a little above, as from a road
            camera.position.set(Math.sin(a) * 60, height * 0.48 + 6, Math.cos(a) * 60);
            camera.lookAt(0, height * 0.48, 0);
            target.viewport.set(view * cell, row * cell, cell, cell);
            target.scissor.copy(target.viewport);
            target.scissorTest = true;
            renderer.setRenderTarget(target);
            renderer.render(scene, camera);
        }
        row++;
    }
    target.scissorTest = false;
    target.viewport.set(0, 0, target.width, target.height);
    target.scissor.set(0, 0, target.width, target.height);
    renderer.setRenderTarget(before.target);
    renderer.setClearColor(before.color, before.alpha);
    renderer.autoClear = before.autoClear;
    renderer.shadowMap.autoUpdate = before.shadows;
    material.dispose();
}

const PICTURE_VERTEX_DECL = `${TREE_VERTEX_DECL}
attribute vec4 picture;
uniform vec2 uAtlas;
varying vec4 vPictureUv;
varying vec4 vPictureMix;
varying vec3 vTint;`;
const PICTURE_VERTEX = /* glsl */`
	{
		${TREE_FADE}
		vec2 toEye = uEye.xz - treeAt.xz;
		float angle = atan( toEye.x, toEye.y );
		vec2 right = normalize( vec2( toEye.y, -toEye.x ) + 1e-5 );
		float slim = mix( 0.88, 1.1, fract( treeLook.y * 7.3 ) );
		float high = mix( 1.12, 0.9, fract( treeLook.y * 7.3 ) );
		transformed = treeAt.xyz + treeAt.w * vec3( right.x * position.x * picture.y * slim, ( position.y - 0.02 ) * picture.z * high, right.y * position.x * picture.y * slim );
		// The two pictures next to this direction, mixed
		float view = mod( ( angle - treeLook.x ) / 6.2831853 * ${IMPOSTOR_VIEWS.toFixed(1)}, ${IMPOSTOR_VIEWS.toFixed(1)} );
		float first = floor( view );
		float second = mod( first + 1.0, ${IMPOSTOR_VIEWS.toFixed(1)} );
		vec2 at = vec2( position.x * 0.5 + 0.5, position.y ) * 0.99 + 0.005;
		vPictureUv = vec4( ( first + at.x ) / uAtlas.x, ( picture.x + at.y ) / uAtlas.y, ( second + at.x ) / uAtlas.x, ( picture.x + at.y ) / uAtlas.y );
		vPictureMix = vec4( smoothstep( 0.25, 0.75, view - first ), treeLook.z, sin( treeLook.x ), cos( treeLook.x ) );
		vTint = mix( vec3( 0.82, 0.86, 0.8 ), vec3( 1.26, 1.12, 0.94 ), treeLook.y );
		vNormal = normalize( normalMatrix * vec3( 0.0, 1.0, 0.0 ) );
		transformedNormal = vNormal;
	}`;
const PICTURE_COLOR = (soft: boolean) => /* glsl */`
	{
		${TREE_DITHER}
		vec4 a = texture2D( tPictures, vPictureUv.xy ), b = texture2D( tPictures, vPictureUv.zw );
		vec4 shown = mix( a, b, vPictureMix.x );
		// Averaged far away a crown would thin out: its alpha goes up again
		float cover = shown.a * ( 1.0 + 0.5 * smoothstep( 1.0, 4.0, length( fwidth( vPictureUv.xy ) ) * uCell ) );
		${soft
        ? `leafAlpha = clamp( ( cover - 0.42 ) / max( fwidth( cover ), 0.1 ) + 0.5, 0.0, 1.0 );
		if ( leafAlpha < 0.02 ) discard;`
        : 'if ( cover < 0.42 ) discard;'}
		diffuseColor.rgb = shown.rgb * shown.rgb * vTint;
		vec3 n = mix( texture2D( tPictureNormals, vPictureUv.xy ).xyz, texture2D( tPictureNormals, vPictureUv.zw ).xyz, vPictureMix.x ) * 2.0 - 1.0;
		pictureNormal = normalize( vec3( vPictureMix.w * n.x + vPictureMix.z * n.z, n.y + 0.02, vPictureMix.w * n.z - vPictureMix.z * n.x ) );
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.78, 0.81, 0.85 ), 0.75 * smoothstep( 0.42, 0.75, vPictureMix.y * smoothstep( 0.05, 0.75, pictureNormal.y ) ) );
		diffuseColor.a = leafAlpha;
	}`;
const PICTURE_DECL = 'uniform sampler2D tPictures;\nuniform sampler2D tPictureNormals;\nuniform float uCell;\nvarying vec4 vPictureUv;\nvarying vec4 vPictureMix;\nvarying vec3 vTint;\nvarying float vTreeFade;\nfloat leafAlpha = 1.0;\nfloat leafLit = 1.0;\nvec3 pictureNormal = vec3( 0.0, 1.0, 0.0 );';

// ---- The field ----

class TreeDraw {
    readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material>;
    readonly at: THREE.InstancedBufferAttribute;
    readonly look: THREE.InstancedBufferAttribute;
    count = 0;
    // The first ones are near enough to cast a shadow into the map
    casters = 0;

    constructor(name: string, model: THREE.BufferGeometry, material: THREE.Material, capacity: number) {
        const g = new THREE.InstancedBufferGeometry();
        for (const [key, attribute] of Object.entries(model.attributes)) g.setAttribute(key, attribute);
        g.index = model.index;
        this.at = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
        this.look = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
        for (const attribute of [this.at, this.look]) attribute.setUsage(THREE.DynamicDrawUsage);
        g.setAttribute('treeAt', this.at);
        g.setAttribute('treeLook', this.look);
        g.instanceCount = 0;
        this.mesh = new THREE.Mesh(g, material);
        this.mesh.name = name;
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.receiveShadow = true;
        limitShadowCasters(this.mesh, () => this.casters);
    }

    add(spot: TreeSpot): number {
        this.at.setXYZW(this.count, spot.x, spot.y, spot.z, spot.size);
        this.look.setXYZW(this.count, spot.yaw, spot.tint, spot.snow, 0);
        return this.count++;
    }

    commit(): void {
        this.mesh.geometry.instanceCount = this.count;
        this.mesh.visible = this.count > 0;
        this.at.needsUpdate = this.look.needsUpdate = this.count > 0;
    }

    dispose(): void {
        this.mesh.geometry.dispose();
        this.mesh.material.dispose();
        this.mesh.customDepthMaterial?.dispose();
    }
}

export class TreeField {
    readonly group = new THREE.Group();
    private readonly near = new Map<TreeSpecies, TreeDraw>();
    private readonly mid = new Map<TreeSpecies, TreeDraw>();
    private readonly eye = { value: new THREE.Vector3() };
    private readonly ranges: Record<'near' | 'mid' | 'picture', { value: THREE.Vector2 }> = {
        near: { value: new THREE.Vector2() }, mid: { value: new THREE.Vector2() }, picture: { value: new THREE.Vector2() }
    };
    private readonly models = new Map<TreeSpecies, THREE.BufferGeometry>();
    private readonly shown: Uint8Array;
    private readonly frustum = new THREE.Frustum();
    private readonly matrix = new THREE.Matrix4();
    private readonly sphere = new THREE.Sphere();
    private readonly leaves: THREE.Texture;
    private pictures: TreeDraw | null = null;
    private picture: THREE.InstancedBufferAttribute | null = null;
    private target: THREE.WebGLRenderTarget | null = null;
    private baked = false;
    private dirty = true;
    private disposed = false;
    private unbind: (() => void) | null = null;

    constructor(readonly spots: readonly TreeSpot[], private quality: TreeQuality, private readonly tier: RenderTier, private readonly multisample = true) {
        this.group.name = 'trees';
        this.shown = new Uint8Array(spots.length).fill(255);
        this.leaves = worldTexture('generated/leaf_atlas', { repeat: false, cutOut: { columns: 4, rows: 4, channel: 1, threshold: 0.5 } });
        for (const species of TREE_SPECIES) {
            const count = spots.reduce((n, spot) => n + (spot.species === species ? 1 : 0), 0);
            if (!count) continue;
            const add = (full: boolean) => {
                const model = treeModel(species, full);
                const range = full ? this.ranges.near : this.ranges.mid;
                const draw = new TreeDraw(`trees-${species}-${full ? 'near' : 'mid'}`, model, this.modelMaterial(range), count);
                draw.mesh.castShadow = true;
                draw.mesh.customDepthMaterial = this.depthMaterial(range);
                (full ? this.near : this.mid).set(species, draw);
                this.group.add(draw.mesh);
                return model;
            };
            const mid = add(false);
            // The pictures show the best model there is
            this.models.set(species, quality.near > 0 ? add(true) : mid);
        }
        this.setQuality(quality);
    }

    private modelMaterial(range: THREE.IUniform): THREE.Material {
        const material = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, envMapIntensity: 0.6, side: THREE.DoubleSide });
        material.alphaToCoverage = this.multisample;
        return patchWorldMaterial(material, {
            uniforms: { tLeaves: { value: this.leaves }, uEye: this.eye, uRange: range },
            vertexDecl: MODEL_VERTEX_DECL,
            vertex: MODEL_VERTEX,
            decl: LEAF_DECL,
            color: LEAF_COLOR(this.multisample),
            // The crown's round shape, not the single cards
            normal: 'normal = normalize( vNormal );',
            emissive: LEAF_LIGHT('normal')
        });
    }

    private depthMaterial(range: THREE.IUniform): THREE.Material {
        const material = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
        material.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, WORLD_UNIFORMS, { tLeaves: { value: this.leaves }, uEye: this.eye, uRange: range });
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', `#include <common>\nuniform float uTime;\n${MODEL_VERTEX_DECL}`)
                .replace('#include <begin_vertex>', `#include <begin_vertex>\nvec3 vNormal, transformedNormal;\n${MODEL_VERTEX}`);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', '#include <common>\nuniform sampler2D tLeaves;\nvarying vec3 vLeafUv;')
                .replace('#include <alphatest_fragment>', 'if ( texture2D( tLeaves, vLeafUv.xy ).g < 0.45 ) discard;');
        };
        material.customProgramCacheKey = () => 'bulli-tree-depth';
        return material;
    }

    /** Bakes the pictures once the leaves are in (again after a lost context). */
    async prepare(renderer: THREE.WebGLRenderer): Promise<void> {
        if (!this.spots.length) return;
        await whenWorldTextureLoaded('generated/leaf_atlas');
        if (this.disposed) return;
        const cell = IMPOSTOR_CELL[this.tier];
        const target = new THREE.WebGLRenderTarget(cell * IMPOSTOR_VIEWS, cell * this.models.size, {
            count: 2, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true, samples: 4
        });
        target.textures.forEach((texture, i) => {
            texture.name = i ? 'tree-picture-normals' : 'tree-pictures';
            texture.anisotropy = 4;
        });
        this.target = target;
        bakePictures(renderer, this.models, target, cell, this.leaves);
        const material = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, envMapIntensity: 0.6, side: THREE.DoubleSide });
        material.alphaToCoverage = this.multisample;
        const card = new THREE.PlaneGeometry(2, 1).translate(0, 0.5, 0);
        const draw = new TreeDraw('trees-pictures', card, patchWorldMaterial(material, {
            uniforms: {
                tPictures: { value: target.textures[0] }, tPictureNormals: { value: target.textures[1] }, uEye: this.eye, uRange: this.ranges.picture,
                uAtlas: { value: new THREE.Vector2(IMPOSTOR_VIEWS, this.models.size) }, uCell: { value: cell * IMPOSTOR_VIEWS }
            },
            vertexDecl: PICTURE_VERTEX_DECL,
            vertex: PICTURE_VERTEX,
            decl: PICTURE_DECL,
            color: PICTURE_COLOR(this.multisample),
            normal: 'normal = normalize( ( viewMatrix * vec4( pictureNormal, 0.0 ) ).xyz );',
            emissive: LEAF_LIGHT('normal')
        }), this.spots.length);
        // Row in the atlas, half width and height
        this.picture = new THREE.InstancedBufferAttribute(new Float32Array(this.spots.length * 4), 4);
        draw.mesh.geometry.setAttribute('picture', this.picture);
        this.pictures = draw;
        this.group.add(draw.mesh);
        this.baked = this.dirty = true;

        // A lost context takes the pictures with it: models until they are
        // baked again on the restored one
        const lost = () => {
            this.baked = false;
            this.dirty = true;
        };
        const restored = () => {
            bakePictures(renderer, this.models, target, cell, this.leaves);
            this.baked = this.dirty = true;
        };
        renderer.domElement.addEventListener('webglcontextlost', lost);
        renderer.domElement.addEventListener('webglcontextrestored', restored);
        this.unbind = () => {
            renderer.domElement.removeEventListener('webglcontextlost', lost);
            renderer.domElement.removeEventListener('webglcontextrestored', restored);
        };
    }

    setQuality(quality: TreeQuality): void {
        // Without a near model the lighter one starts at the camera
        this.quality = this.near.size ? quality : { ...quality, near: 0 };
        this.dirty = true;
    }

    /** Picks the models of every tree for this camera. */
    update(camera: THREE.Camera): void {
        const { x, y, z } = camera.position;
        this.eye.value.set(x, y, z);
        this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this.frustum.setFromProjectionMatrix(this.matrix);
        const { quality, baked, spots } = this;
        let changed = this.dirty;
        for (let i = 0; i < spots.length; i++) {
            const spot = spots[i];
            const dx = spot.x - x, dz = spot.z - z;
            const d = Math.sqrt(dx * dx + dz * dz);
            let bits = treeModelsAt(d, quality, baked);
            if (bits & 3) {
                if (d < SHADOW_REACH) bits |= CASTS;
                // Out of view: only while its shadow may fall into it
                this.sphere.center.set(spot.x, spot.y + 6, spot.z);
                this.sphere.radius = 34;
                if (!this.frustum.intersectsSphere(this.sphere)) bits &= ~3;
            }
            if (bits !== this.shown[i]) {
                this.shown[i] = bits;
                changed = true;
            }
        }
        if (changed) this.write();
    }

    private write(): void {
        this.dirty = false;
        const { near, mid, sight } = this.quality;
        this.ranges.near.value.set(-1, near);
        this.ranges.mid.value.set(near > 0 ? near : -1, this.baked ? mid : 1e6);
        this.ranges.picture.value.set(mid, sight);
        const models = [...this.near.values(), ...this.mid.values()];
        for (const draw of models) draw.count = 0;
        if (this.pictures) this.pictures.count = 0;
        const rows = [...this.models.keys()];
        for (const casts of [CASTS, 0]) {
            for (let i = 0; i < this.spots.length; i++) {
                const bits = this.shown[i], spot = this.spots[i];
                if ((bits & CASTS) !== casts) continue;
                if (bits & 1) this.near.get(spot.species)!.add(spot);
                if (bits & 2) this.mid.get(spot.species)!.add(spot);
                if (bits & 4 && this.pictures) {
                    const k = this.pictures.add(spot);
                    const frame = PICTURE_FRAMES[spot.species];
                    this.picture!.setXYZW(k, rows.indexOf(spot.species), frame.half, frame.height, 0);
                }
            }
            if (casts) for (const draw of models) draw.casters = draw.count;
        }
        for (const draw of models) draw.commit();
        this.pictures?.commit();
        if (this.picture) this.picture.needsUpdate = true;
    }

    stats(): { near: number; mid: number; pictures: number; baked: boolean } {
        const sum = (draws: Map<TreeSpecies, TreeDraw>) => [...draws.values()].reduce((n, draw) => n + draw.count, 0);
        return { near: sum(this.near), mid: sum(this.mid), pictures: this.pictures?.count ?? 0, baked: this.baked };
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.unbind?.();
        this.unbind = null;
        for (const draw of [...this.near.values(), ...this.mid.values()]) draw.dispose();
        // Baking the pictures drew the models themselves, not their instances
        for (const model of this.models.values()) model.dispose();
        this.pictures?.dispose();
        this.target?.dispose();
        this.pictures = this.target = this.picture = null;
        this.baked = false;
        this.near.clear();
        this.mid.clear();
        this.models.clear();
        this.group.clear();
    }
}

const PICTURE_FRAMES = Object.fromEntries(TREE_SPECIES.map(species => [species, pictureFrame(species)])) as Record<TreeSpecies, { half: number; height: number }>;
