import * as THREE from 'three';
import type { RenderTier } from '../effects/renderQuality.js';
import { WORLD_UNIFORMS } from './look.js';

// The shadows of the key light (sun or moon). Desktops have two cascades:
// - near: 68 m around and ahead of the car at 3 cm a texel, every frame;
// - far: 320 m at 16 cm, the static world only. It is drawn again when the
//   view has moved on or the sun has, a few times a second at most, and in
//   parts over a few frames: no single frame pays for all of it. A second
//   far map takes the parts while the first is still in use.
// All lie side by side in one texture, far | near | far: the terrain already
// binds as many textures as a program may (16). Phones keep the near map
// alone. Software WebGL has none (SHADOWS.enabled).
//
// Both maps snap to their own texel grid, so edges stand still while the
// camera drives. As the sun moves, the grid turns around an anchor close to
// the view, not around the world's origin: a kilometer of lever arm would
// make every edge flicker by a texel each frame.

export const SHADOWS = {
    // No shadow map on a CPU rasterizer: the shadow pass and the 3 x 3
    // lookups in every lit pixel cost SwiftShader about a seventh of each
    // frame, and the depth programs half a second of compiling per page
    // (docs/phase-3-design.md A71). The contact shadows under the cars stay.
    enabled: { desktop: true, mobile: true, software: false } as Record<RenderTier, boolean>,
    // Half size of the square a map covers (in light space, meters). On the
    // ground it reaches 1 / sin(sun elevation) times as far along the light.
    near: {
        halfExtent: { desktop: 34, mobile: 42, software: 42 } as Record<RenderTier, number>,
        mapSize: { desktop: 2048, mobile: 1024, software: 1024 } as Record<RenderTier, number>,
        // The covered square is pushed ahead in the view direction as far as
        // it can while it still covers these points around the car (meters
        // forward, meters to the side), where the chase camera sees the ground
        // right next to the car.
        mustCover: {
            desktop: [[-9, 11], [4, 17]], mobile: [[-13, 16], [5, 26]], software: [[-13, 16], [5, 26]]
        } as Record<RenderTier, [number, number][]>,
        lookAhead: { min: 5, max: 90 },
        bias: -0.0003,
        normalBias: 0.03,
        // Width of the soft edge in texels of the 3 x 3 filter
        radius: 1.5,
        distance: 240,
        depth: 480
    },
    far: {
        halfExtent: 160,
        mapSize: 2048,
        ahead: 95,
        // Meters the lookup starts above the surface, and per unit of slope
        lift: 0.12,
        slopeLift: 0.22,
        distance: 420,
        depth: 840,
        // Smaller things (posts, rocks, rails) are left out of the far map: at
        // 16 cm a texel they are noise, and they are most of its triangles
        minRadius: 3.4,
        // Frames one drawing is spread over
        parts: 3,
        // Drawn again after the view moved this far (m), the light turned
        // this much (radians) or this long passed (s; buildings stream in)
        moved: 16,
        turned: 0.006,
        seconds: 2.5
    },
    // Shadows fade out over this part of a map towards its border, so the end
    // of the covered area is a soft falloff, not a hard line.
    edgeFade: 0.12,
    // Without a far map, tree shadows on the terrain fade out between these
    // camera distances (meters). Streets and plazas keep their shadows.
    terrainFade: { start: 55, end: 110 },
    // The grid's anchor moves on in steps of this size (m)
    anchor: 128
};

const _up = new THREE.Vector3(0, 1, 0);
const _side = new THREE.Vector3();
const _offset = new THREE.Vector3();
const _center = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _target = new THREE.Vector3();
const _toAtlas = new THREE.Matrix4();

// Uniforms of the lookup in every lit material (three clones a material's
// uniforms, but hands typed arrays on as they are, so these stay shared):
// the way from the near map's coordinates to the far map's, and
// (width of a map in the atlas, offset of the near one, far map 0/1, its offset)
const FAR_MATRIX = new Float32Array(16);
const ATLAS = new Float32Array([1, 0, 0, 0]);
export const SHADOW_UNIFORMS = {
    bulliShadowFar: { value: FAR_MATRIX },
    bulliShadowAtlas: { value: ATLAS }
};

/** One orthographic map whose camera snaps to its texels. */
class Cascade {
    readonly camera: THREE.OrthographicCamera;
    readonly matrix = new THREE.Matrix4();
    readonly frustum = new THREE.Frustum();
    private readonly texel: number;
    private readonly anchor = new THREE.Vector3();
    readonly center = new THREE.Vector3();

    constructor(readonly halfExtent: number, mapSize: number, private readonly distance: number, depth: number) {
        this.camera = new THREE.OrthographicCamera(-halfExtent, halfExtent, halfExtent, -halfExtent, 1, depth);
        this.texel = 2 * halfExtent / mapSize;
    }

    /** Puts the map over `focus`, snapped to whole texels in the light's view plane. */
    place(focus: THREE.Vector3, x: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3): void {
        const { anchor, center, camera } = this;
        const grid = SHADOWS.anchor;
        if (Math.abs(focus.x - anchor.x) > grid || Math.abs(focus.y - anchor.y) > grid || Math.abs(focus.z - anchor.z) > grid) {
            anchor.set(Math.round(focus.x / grid) * grid, Math.round(focus.y / grid) * grid, Math.round(focus.z / grid) * grid);
        }
        _offset.subVectors(focus, anchor);
        center.copy(anchor)
            .addScaledVector(x, Math.round(_offset.dot(x) / this.texel) * this.texel)
            .addScaledVector(y, Math.round(_offset.dot(y) / this.texel) * this.texel)
            .addScaledVector(z, _offset.dot(z));
        camera.position.copy(center).addScaledVector(z, this.distance);
        camera.lookAt(_target.copy(center));
        camera.updateMatrixWorld();
        this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this.frustum.setFromProjectionMatrix(this.matrix);
    }

    /** World to the map's place in the atlas ([0, 1] of the whole texture). */
    toAtlas(viewport: THREE.Vector4, columns: number, out: THREE.Matrix4): THREE.Matrix4 {
        const sx = viewport.z / columns, ox = viewport.x / columns;
        _toAtlas.set(
            0.5 * sx, 0, 0, 0.5 * sx + ox,
            0, 0.5, 0, 0.5,
            0, 0, 0.5, 0.5,
            0, 0, 0, 1
        );
        return out.multiplyMatrices(_toAtlas, this.matrix);
    }
}

const FIRST = new THREE.Vector4(0, 0, 1, 1);
const SECOND = new THREE.Vector4(1, 0, 1, 1);
const THIRD = new THREE.Vector4(2, 0, 1, 1);

/**
 * The shadow of the key light as three draws it: each frame it asks for the
 * number of viewports, then for camera and frustum of each. While a far map
 * is being drawn, viewport 0 is its next part. three clears once, before
 * viewport 0: the scissor of the texture holds that to the near map and, for
 * the first part, the far map that is begun (next to it on either side).
 */
class CascadeShadow extends THREE.DirectionalLight {
    /** Part of the far map to draw this frame, -1: none */
    part = -1;
    private readonly columns: number;
    // The far map in use and the one being drawn
    private front = FIRST;
    private back = THIRD;
    private readonly frontMatrix = new THREE.Matrix4();

    /**
     * `onView`: called right before each map is drawn, with the part of the
     * far map or -1 for the near one.
     */
    constructor(readonly near: Cascade, readonly far: Cascade | null, mapSize: number, onView: (part: number) => void) {
        super(0xffffff, 0);
        const { shadow } = this;
        const columns = this.columns = far ? 3 : 1;
        const nearViewport = far ? SECOND : FIRST;
        ATLAS.set([1 / columns, nearViewport.x / columns, 0, 0]);
        shadow.mapSize.set(mapSize, mapSize);
        shadow.camera = near.camera;
        shadow.bias = SHADOWS.near.bias;
        shadow.normalBias = SHADOWS.near.normalBias;
        shadow.radius = SHADOWS.near.radius;
        shadow.getFrameExtents = () => _extents.set(columns, 1);
        const isFar = (index: number) => this.part >= 0 && index === 0;
        shadow.getViewportCount = () => (this.part >= 0 ? 2 : 1);
        shadow.getViewport = index => (isFar(index) ? this.back : nearViewport);
        shadow.updateMatrices = () => {
            const { map } = shadow;
            if (map) {
                // Only what is begun anew is cleared
                const width = map.width / columns;
                const begins = this.part === 0;
                map.scissorTest = true;
                map.scissor.set(width * (begins ? Math.min(this.back.x, nearViewport.x) : nearViewport.x), 0, width * (begins ? 2 : 1), map.height);
            }
            near.toAtlas(nearViewport, columns, shadow.matrix);
            this.updateLookup();
        };
        // Not in three's types: one camera and frustum per viewport, asked for
        // right before the viewport is drawn
        const views = shadow as unknown as { getCamera(index: number): THREE.Camera; getFrustum(index?: number): THREE.Frustum };
        views.getCamera = index => (isFar(index) ? far!.camera : near.camera);
        views.getFrustum = (index = this.part >= 0 ? 1 : 0) => {
            onView(isFar(index) ? this.part : -1);
            return isFar(index) ? far!.frustum : near.frustum;
        };
    }

    /** The far map that was being drawn is whole: it is the one in use now. */
    swap(): void {
        [this.front, this.back] = [this.back, this.front];
        this.far!.toAtlas(this.front, this.columns, this.frontMatrix);
        ATLAS[2] = 1;
        ATLAS[3] = this.front.x / this.columns;
        this.updateLookup();
    }

    /** There is no far map to use until the next swap(). */
    drop(): void {
        this.part = -1;
        ATLAS[2] = 0;
    }

    // From the near map's coordinates back to the world, on to the far map's
    private updateLookup(): void {
        if (!this.far) return;
        _toAtlas.copy(this.shadow.matrix).invert().premultiply(this.frontMatrix);
        FAR_MATRIX.set(_toAtlas.elements);
    }
}
const _extents = new THREE.Vector2();

export class KeyShadows {
    /** The light that lights the scene (color and intensity: look.ts applyLight). */
    readonly light: THREE.DirectionalLight;
    private readonly cascades: CascadeShadow;
    private readonly lightX = new THREE.Vector3(1, 0, 0);
    private readonly lightY = new THREE.Vector3(0, 1, 0);
    private readonly farFocus = new THREE.Vector3(Infinity, 0, 0);
    private readonly farWanted = new THREE.Vector3();
    private readonly farDirection = new THREE.Vector3();
    private farDrawnAt = -Infinity;
    // The casters of the far map by the part they are drawn in
    private readonly parts = Array.from({ length: SHADOWS.far.parts }, () => new Set<THREE.Object3D>());
    private partDrawn = false;
    // What dressScene() changed, and how it was
    private readonly changed: { object: THREE.Object3D; visible: boolean; castShadow: boolean }[] = [];

    /**
     * `movers`: what drives around. The far map is drawn now and then only
     * and would keep their shadows where they were. `openScissor` ends the
     * scissor test of the clear: the maps are drawn next to each other.
     */
    constructor(
        private readonly scene: THREE.Scene, private readonly tier: RenderTier, enabled: boolean,
        private readonly movers: () => Iterable<THREE.Object3D>, private readonly openScissor: () => void = () => undefined
    ) {
        const { near, far } = SHADOWS;
        const mapSize = near.mapSize[tier];
        const nearMap = new Cascade(near.halfExtent[tier], mapSize, near.distance, near.depth);
        const farMap = enabled && tier === 'desktop' ? new Cascade(far.halfExtent, mapSize, far.distance, far.depth) : null;
        this.cascades = new CascadeShadow(nearMap, farMap, mapSize, part => { this.openScissor(); this.dressScene(part); });
        this.light = this.cascades;
        this.light.name = 'key-light';
        this.light.castShadow = enabled;
        scene.add(this.light, this.light.target);
    }

    /** The far map is empty again (lost context, another map's world). */
    invalidate(): void {
        this.farDrawnAt = -Infinity;
        this.cascades.drop();
    }

    /** After the frame: the scene as it was, on to the next part of the far map. */
    endFrame(): void {
        this.dressScene(-1);
        if (!this.partDrawn) return;
        this.partDrawn = false;
        if (++this.cascades.part < this.parts.length) return;
        this.cascades.part = -1;
        this.cascades.swap();
    }

    /**
     * Places the maps for a view: around `focus` (the car), pushed ahead in
     * the horizontal direction `view` (null: exactly on the focus). The last
     * call before a frame counts.
     */
    place(focus: THREE.Vector3, view: THREE.Vector3 | null, now: number): void {
        const { light, cascades, lightX, lightY, farWanted } = this;
        const direction = WORLD_UNIFORMS.uSunDir.value;
        lightX.crossVectors(_up, direction);
        if (lightX.lengthSq() < 1e-6) lightX.set(1, 0, 0);
        else lightX.normalize();
        lightY.crossVectors(direction, lightX);

        _center.copy(focus);
        if (view) _center.addScaledVector(view, this.lookAhead(view));
        cascades.near.place(_center, lightX, lightY, direction);
        // three takes the light's direction from here
        light.target.position.copy(cascades.near.center);
        light.position.copy(cascades.near.center).addScaledVector(direction, SHADOWS.near.distance);

        if (!cascades.far) return;
        const { far } = SHADOWS;
        farWanted.copy(focus);
        if (view) farWanted.addScaledVector(view, far.ahead);
        const due = farWanted.distanceTo(this.farFocus) >= far.moved || direction.angleTo(this.farDirection) >= far.turned
            || now - this.farDrawnAt >= far.seconds * 1000;
        // One that is begun is finished first, as it was begun
        if (due && cascades.part < 0) {
            cascades.part = 0;
            cascades.far.place(farWanted, lightX, lightY, direction);
        }
        this.now = now;
    }

    private now = 0;

    // What casts into which map: called right before each map is drawn, with
    // the part of the far map or -1 for the near one
    private dressScene(part: number): void {
        for (const { object, visible, castShadow } of this.changed) {
            object.visible = visible;
            object.castShadow = castShadow;
        }
        this.changed.length = 0;
        if (part < 0) return;
        this.partDrawn = true;
        if (part === 0) {
            this.farDrawnAt = this.now;
            this.farFocus.copy(this.farWanted);
            this.farDirection.copy(WORLD_UNIFORMS.uSunDir.value);
            this.divide();
        }
        const casters = this.parts[part];
        this.scene.traverse(object => {
            const casts = casters.has(object);
            if (object.castShadow === casts && !casts) return;
            this.changed.push({ object, visible: object.visible, castShadow: object.castShadow });
            object.castShadow = casts;
            if (casts) object.visible = true;
        });
    }

    // Who casts into the far map, in parts of about as many triangles each
    private divide(): void {
        for (const part of this.parts) part.clear();
        const movers = new Set(this.movers());
        const found: { mesh: THREE.Mesh; triangles: number }[] = [];
        const { frustum } = this.cascades.far!;
        const visit = (object: THREE.Object3D, seen: boolean) => {
            if (movers.has(object)) return;
            seen &&= object.visible;
            const mesh = object as THREE.Mesh;
            // The town (world/mapWorld.ts: kit-<level>:<cell>) from its plain far
            // blocks alone, which are always there: finer ones would double the
            // triangles and look the same at 16 cm a texel
            const town = object.name.startsWith('kit-');
            if (mesh.isMesh && (town ? object.name.startsWith('kit-0:') : seen && mesh.castShadow && this.large(mesh))
                && (!mesh.frustumCulled || frustum.intersectsObject(mesh))) {
                found.push({ mesh, triangles: triangleCount(mesh) });
            }
            for (const child of object.children) visit(child, seen);
        };
        visit(this.scene, true);
        found.sort((a, b) => b.triangles - a.triangles);
        const load = this.parts.map(() => 0);
        for (const { mesh, triangles } of found) {
            const lightest = load.indexOf(Math.min(...load));
            this.parts[lightest].add(mesh);
            load[lightest] += triangles;
        }
    }

    private large(mesh: THREE.Mesh): boolean {
        if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
        const scale = mesh.getWorldScale(_scale);
        return mesh.geometry.boundingSphere!.radius * Math.max(scale.x, scale.y, scale.z) >= SHADOWS.far.minRadius;
    }

    // How far to push the near square ahead of the car in `view` (horizontal,
    // unit length). Along the light the square covers much more ground than
    // across it, so the push depends on the angle between view and light:
    // when driving across the light it stays small, when driving towards or
    // away from it the covered area reaches far ahead. Every mustCover point
    // has to stay inside the square, which bounds the push from above.
    private lookAhead(view: THREE.Vector3): number {
        const { lookAhead } = SHADOWS.near;
        const extent = this.cascades.near.halfExtent;
        _side.set(-view.z, 0, view.x);
        const viewX = view.dot(this.lightX);
        const viewY = view.dot(this.lightY);
        let limit = lookAhead.max;
        for (const [forward, sideways] of SHADOWS.near.mustCover[this.tier]) {
            for (const sign of [-1, 1]) {
                // Light-space position of the point relative to the car
                const px = forward * viewX + sign * sideways * _side.dot(this.lightX);
                const py = forward * viewY + sign * sideways * _side.dot(this.lightY);
                // Inside while |p - d * view| <= halfExtent on both axes
                if (viewX > 1e-4) limit = Math.min(limit, (px + extent) / viewX);
                else if (viewX < -1e-4) limit = Math.min(limit, (px - extent) / viewX);
                if (viewY > 1e-4) limit = Math.min(limit, (py + extent) / viewY);
                else if (viewY < -1e-4) limit = Math.min(limit, (py - extent) / viewY);
            }
        }
        return Math.max(lookAhead.min, limit);
    }
}

function triangleCount(mesh: THREE.Mesh): number {
    const { index, attributes, drawRange } = mesh.geometry;
    const count = Math.min((index ?? attributes.position).count, drawRange.count);
    return count / 3 * ((mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh).count : 1);
}

// --- Shadow lookup --------------------------------------------------------------

const SHADOW_PATCH_MARKER = '// bulli: shadow cascades';

// The programs that light with the key light
const LIT_SHADERS = ['standard', 'physical', 'lambert', 'phong', 'toon', 'shadow'] as const;

/**
 * Changes to three's lookup of the directional (key light) shadow, patched
 * into the shared chunks before any material compiles:
 * - Shadows fade out towards the border of the near map instead of ending
 *   at a hard line; where there is a far map they change over to it.
 * - Materials that define BULLI_GRAZING_SHADOW_FADE (the terrain) drop the
 *   shadow where the light only grazes the surface. The terrain casts no
 *   shadow itself, so without this, tree shadows on slopes facing away from
 *   a low sun become long, dark streaks on otherwise lit grass. Without a
 *   far map it also fades out with distance, or trees on distant, hazy hills
 *   would leave dark silhouettes hanging in the air.
 * Both work on the result of getShadow() at its call site, so they do not
 * depend on the filter (PCF, VSM, basic) that three compiles for it.
 */
export function patchShadowChunks(): boolean {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.lights_fragment_begin.includes(SHADOW_PATCH_MARKER)) return true;

    const directional = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
    if (!chunks.lights_fragment_begin.includes(directional)) {
        console.warn('shadows: shadow chunk changed, cascades and shadow fades disabled');
        ATLAS[2] = 0;
        return false;
    }
    for (const name of LIT_SHADERS) Object.assign(THREE.ShaderLib[name].uniforms, SHADOW_UNIFORMS);
    chunks.lights_pars_begin = /* glsl */`uniform mat4 bulliShadowFar;
uniform vec4 bulliShadowAtlas;
${chunks.lights_pars_begin}`;
    chunks.lights_fragment_begin = chunks.lights_fragment_begin.replace(
        directional,
        /* glsl */`{
			${SHADOW_PATCH_MARKER}
			float bulliShadow = 1.0;
			if ( directLight.visible && receiveShadow ) {
				vec2 bulliMapSize = directionalLightShadow.shadowMapSize / vec2( bulliShadowAtlas.x, 1.0 );
				vec2 bulliUv = vec2( ( vDirectionalShadowCoord[ i ].x - bulliShadowAtlas.y ) / bulliShadowAtlas.x, vDirectionalShadowCoord[ i ].y );
				vec2 bulliEdge = min( bulliUv, 1.0 - bulliUv );
				float bulliNear = smoothstep( 0.0, ${SHADOWS.edgeFade.toFixed(3)}, min( bulliEdge.x, bulliEdge.y ) );
				if ( bulliShadowAtlas.z > 0.5 && bulliNear < 1.0 ) {
					vec4 bulliFar = bulliShadowFar * vDirectionalShadowCoord[ i ];
					// The far map's texels are wide: start above the surface, more so
					// where the light grazes it
					float bulliSlope = clamp( dot( geometryNormal, directLight.direction ), 0.12, 1.0 );
					bulliFar.z -= ( ${SHADOWS.far.lift.toFixed(3)} + ${SHADOWS.far.slopeLift.toFixed(3)} * sqrt( 1.0 - bulliSlope * bulliSlope ) / bulliSlope ) / ${SHADOWS.far.depth.toFixed(1)};
					bulliUv = vec2( ( bulliFar.x - bulliShadowAtlas.w ) / bulliShadowAtlas.x, bulliFar.y );
					bulliEdge = min( bulliUv, 1.0 - bulliUv );
					float bulliInside = smoothstep( 0.0, ${SHADOWS.edgeFade.toFixed(3)}, min( bulliEdge.x, bulliEdge.y ) );
					if ( bulliInside > 0.0 ) bulliShadow = mix( 1.0, getShadow( directionalShadowMap[ 0 ], bulliMapSize, directionalLightShadow.shadowIntensity, 0.0, 1.0, bulliFar ), bulliInside );
				}
				if ( bulliNear > 0.0 ) bulliShadow = mix( bulliShadow, getShadow( directionalShadowMap[ i ], bulliMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ), bulliNear );
				#ifdef BULLI_GRAZING_SHADOW_FADE
				bulliShadow = mix( 1.0, bulliShadow, smoothstep( 0.05, 0.3, dot( geometryNormal, directLight.direction ) ) );
				if ( bulliShadowAtlas.z < 0.5 ) bulliShadow = mix( bulliShadow, 1.0, smoothstep( ${SHADOWS.terrainFade.start.toFixed(1)}, ${SHADOWS.terrainFade.end.toFixed(1)}, length( vViewPosition ) ) );
				#endif
			}
			directLight.color *= bulliShadow;
		}`
    );
    return true;
}

const SHADOW_FILTER_MARKER = '// bulli: 3x3 PCF';

/**
 * Replaces the five taps of three's PCF (a Vogel disk rotated per pixel by
 * interleaved gradient noise) with a 3 x 3 grid of hardware-filtered
 * lookups. That is the penumbra of r160's PCFSoftShadowMap: smooth, where
 * the rotated disk leaves a grainy dither along every shadow edge (there is
 * no temporal filter to hide it).
 */
export function patchShadowFilter(): boolean {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.shadowmap_pars_fragment.includes(SHADOW_FILTER_MARKER)) return true;
    // The sampling expression of getShadow() in the PCF branch
    const vogel = /shadow = \(\s*texture\( shadowMap, vec3\( shadowCoord\.xy \+ vogelDiskSample\( 0, 5, phi \) \* radius, shadowCoord\.z \) \)[\s\S]*?\) \* 0\.2;/;
    if (!vogel.test(chunks.shadowmap_pars_fragment)) {
        console.warn('shadows: PCF shadow chunk changed, shadow filter not patched');
        return false;
    }
    chunks.shadowmap_pars_fragment = chunks.shadowmap_pars_fragment.replace(vogel, /* glsl */`${SHADOW_FILTER_MARKER}
				shadow = 0.0;
				for ( int bx = - 1; bx <= 1; bx ++ ) {
					for ( int by = - 1; by <= 1; by ++ ) {
						shadow += texture( shadowMap, vec3( shadowCoord.xy + vec2( float( bx ), float( by ) ) * texelSize * shadowRadius, shadowCoord.z ) );
					}
				}
				shadow *= 1.0 / 9.0;`);
    return true;
}
