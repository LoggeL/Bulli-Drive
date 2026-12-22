import * as THREE from 'three';
import type { Heightfield } from '../../shared/map/heightfield.js';

// The baked heights on the GPU: the sea reads its depth from them, the
// ground cover stands on them.

export function heightTexture(hf: Heightfield): THREE.DataTexture {
    const { cols, rows } = hf.spec;
    const texture = new THREE.DataTexture(hf.q, cols, rows, THREE.RedIntegerFormat, THREE.UnsignedShortType);
    texture.internalFormat = 'R16UI';
    texture.name = 'terrain-heights';
    texture.minFilter = texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    // Rows of 1001 × 2 bytes are not 4-byte aligned
    texture.unpackAlignment = 2;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    return texture;
}

export function heightUniforms(texture: THREE.DataTexture, hf: Heightfield): Record<string, THREE.IUniform> {
    const { spec } = hf;
    return {
        tHeights: { value: texture },
        uHeightGrid: { value: new THREE.Vector4(spec.originX, spec.originZ, spec.cellSize, spec.cols) },
        uHeightScale: { value: new THREE.Vector2(spec.heightOffset, spec.heightScale) }
    };
}

// heightAt in GLSL: clamp into the grid, four texels, bilinear in the same
// order (float32 here; the sim's doubles only matter for the sim)
export const HEIGHT_GLSL = /* glsl */`
uniform highp usampler2D tHeights;
uniform vec4 uHeightGrid;
uniform vec2 uHeightScale;
float groundAt( vec2 p ) {
	vec2 g = ( p - uHeightGrid.xy ) / uHeightGrid.z;
	g = clamp( g, vec2( 0.0 ), vec2( uHeightGrid.w - 1.0 ) );
	vec2 c = min( floor( g ), vec2( uHeightGrid.w - 2.0 ) );
	vec2 f = g - c;
	ivec2 k = ivec2( c );
	float h00 = float( texelFetch( tHeights, k, 0 ).r );
	float h10 = float( texelFetch( tHeights, k + ivec2( 1, 0 ), 0 ).r );
	float h01 = float( texelFetch( tHeights, k + ivec2( 0, 1 ), 0 ).r );
	float h11 = float( texelFetch( tHeights, k + ivec2( 1, 1 ), 0 ).r );
	float top = h00 + ( h10 - h00 ) * f.x;
	float bottom = h01 + ( h11 - h01 ) * f.x;
	return uHeightScale.x + ( top + ( bottom - top ) * f.y ) * uHeightScale.y;
}`;
