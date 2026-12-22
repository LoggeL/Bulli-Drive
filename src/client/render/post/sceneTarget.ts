import type { PostPipeline } from './pipeline.js';

// The post-processing of this page, for whoever compiles shaders for the
// scene: three builds a program per output, so a warmup has to know where
// the scene will be drawn.

let post: PostPipeline | null = null;

export function setPost(next: PostPipeline | null): void {
    post = next;
}

export function activePost(): PostPipeline | null {
    return post;
}

/** Runs a shader warmup for the target the scene is drawn into. */
export function compilingForScene<T>(compile: () => T): T {
    return post ? post.compiling(compile) : compile();
}
