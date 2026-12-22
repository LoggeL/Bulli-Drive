// The views of the own car (camera/ChaseCamera.ts), in the order of the V key
export const CAMERA_MODES = ['near', 'far', 'hood'] as const;
export type CameraMode = (typeof CAMERA_MODES)[number];
