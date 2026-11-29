// Capture surface: sanitize + land a browser-extension capture as
// `<dir>/<slug>/index.html` plus `assets/`, under the workspace lock, never
// overwriting and never escaping the workspace. See write.ts for the pipeline.

export { CAPTURE_LIMITS } from "./contracts";
export type { CaptureAsset, WriteCaptureInput, WriteCaptureResult } from "./contracts";
export { isCaptureDirSegment } from "./dir-segment";
export { sanitizeCaptureHtml } from "./sanitize";
export { slugOf } from "./slug";
export { writeCapture } from "./write";
