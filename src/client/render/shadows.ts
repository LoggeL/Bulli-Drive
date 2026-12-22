import * as THREE from 'three';
import type { RenderTier } from '../effects/renderQuality.js';
import { WORLD_UNIFORMS } from './look.js';

// The shadows of the key light (sun or moon). Desktops have two cascades:
// - near: 68 m around and ahead of the car at 3 cm a texel, every frame;
// - far: 320 m at 16 cm, the static world only. It is drawn again when the
//   view has moved on or the sun has, a few times a second at most, so the
//   distance has shadows for the price of one more pass now and then.
// Both lie side by side in one texture: the terrain already binds as many
// textures as a program may (16). Phones keep the near map alone. Software
// WebGL has none (SHADOWS.enabled).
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
// (width of the near map in the atlas, its offset, far map 0/1, unused)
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

const NEAR_VIEWPORT = new THREE.Vector4(0, 0, 1, 1);
const FAR_VIEWPORT = new THREE.Vector4(1, 0, 1, 1);

/**
 * The shadow of the key light as three draws it: each frame it asks for the
 * number of viewports, then for camera and frustum of each. The far map is
 * viewport 0 when it is due; the clear that three does before viewport 0 is
 * held to the near map's part of the texture otherwise (scissor).
 */
class CascadeShadow extends THREE.DirectionalLight {
    farDue = false;

    constructor(readonly near: Cascade, readonly far: Cascade | null, mapSize: number, private readonly onFar: (drawing: boolean) => void) {
        super(0xffffff, 0);
        const { shadow } = this;
        const columns = far ? 2 : 1;
        shadow.mapSize.set(mapSize, mapSize);
        shadow.camera = near.camera;
        shadow.bias = SHADOWS.near.bias;
        shadow.normalBias = SHADOWS.near.normalBias;
        shadow.radius = SHADOWS.near.radius;
        shadow.getFrameExtents = () => _extents.set(columns, 1);
        const isFar = (index: number) => this.farDue && index === 0;
        shadow.getViewportCount = () => (this.farDue ? 2 : 1);
        shadow.getViewport = index => (isFar(index) ? FAR_VIEWPORT : NEAR_VIEWPORT);
        shadow.updateMatrices = () => {
            const { map } = shadow;
            if (map) {
                // Only what is drawn again is cleared
                const { width, height } = map;
                map.scissorTest = true;
                map.scissor.set(0, 0, this.farDue ? width : width / columns, height);
            }
            near.toAtlas(NEAR_VIEWPORT, columns, shadow.matrix);
            if (!far) return;
            if (this.farDue) far.toAtlas(FAR_VIEWPORT, columns, _farAtlas);
            // From the near map's coordinates back to the world, on to the far map's
            _toAtlas.copy(shadow.matrix).invert().premultiply(_farAtlas);
            FAR_MATRIX.set(_toAtlas.elements);
        };
        // Not in three's types: one camera and frustum per viewport, asked for
        // right before the viewport is drawn
        const views = shadow as unknown as { getCamera(index: number): THREE.Camera; getFrustum(index?: number): THREE.Frustum };
        views.getCamera = index => (isFar(index) ? far!.camera : near.camera);
        views.getFrustum = (index = this.farDue ? 1 : 0) => {
            onFar(isFar(index));
            return isFar(index) ? far!.frustum : near.frustum;
        };
    }
}
const _extents = new THREE.Vector2();
const _farAtlas = new THREE.Matrix4();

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
    private readonly hidden: THREE.Object3D[] = [];
    private readonly added: THREE.Object3D[] = [];

    /**
     * `movers`: what drives around. The far map is drawn now and then only
     * and would keep their shadows where they were.
     */
    constructor(private readonly scene: THREE.Scene, private readonly tier: RenderTier, enabled: boolean, private readonly movers: () => Iterable<THREE.Object3D>) {
        const { near, far } = SHADOWS;
        const mapSize = near.mapSize[tier];
        const nearMap = new Cascade(near.halfExtent[tier], mapSize, near.distance, near.depth);
        const farMap = enabled && tier === 'desktop' ? new Cascade(far.halfExtent, mapSize, far.distance, far.depth) : null;
        this.cascades = new CascadeShadow(nearMap, farMap, mapSize, drawing => this.dressScene(drawing));
        this.light = this.cascades;
        this.light.name = 'key-light';
        this.light.castShadow = enabled;
        ATLAS.set(farMap ? [0.5, 0, 1, 0] : [1, 0, 0, 0]);
        scene.add(this.light, this.light.target);
    }

    /** The far map is empty again (lost context, another map's world). */
    invalidate(): void {
        this.farDrawnAt = -Infinity;
    }

    /** After the frame: the scene as it was, the far map no longer due. */
    endFrame(): void {
        this.dressScene(false);
        this.cascades.farDue = false;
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
        cascades.farDue = farWanted.distanceTo(this.farFocus) >= far.moved || direction.angleTo(this.farDirection) >= far.turned
            || now - this.farDrawnAt >= far.seconds * 1000;
        if (cascades.farDue) cascades.far.place(farWanted, lightX, lightY, direction);
        this.now = now;
    }

    private now = 0;

    // What casts into which map: called right before each map is drawn
    private dressScene(far: boolean): void {
        for (const object of this.hidden) object.visible = true;
        for (const object of this.added) object.castShadow = false;
        this.hidden.length = this.added.length = 0;
        if (!far) return;
        this.farDrawnAt = this.now;
        this.farFocus.copy(this.farWanted);
        this.farDirection.copy(WORLD_UNIFORMS.uSunDir.value);
        const hide = (object: THREE.Object3D) => {
            if (!object.visible) return;
            object.visible = false;
            this.hidden.push(object);
        };
        for (const object of this.movers()) hide(object);
        this.scene.traverseVisible(object => {
            const mesh = object as THREE.InstancedMesh;
            if (!mesh.isMesh) return;
            // The far blocks of the town (world/mapWorld.ts: kit-<cell>) cast
            // no shadow into the near map; here they are what counts
            if (mesh.name.startsWith('kit-') && !mesh.castShadow) {
                mesh.castShadow = true;
                this.added.push(mesh);
                return;
            }
            if (!mesh.castShadow) return;
            if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
            const scale = mesh.getWorldScale(_scale);
            if (mesh.geometry.boundingSphere!.radius * Math.max(scale.x, scale.y, scale.z) < SHADOWS.far.minRadius) hide(mesh);
        });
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
					bulliUv = vec2( bulliFar.x * 2.0 - 1.0, bulliFar.y );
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
