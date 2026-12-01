// This layer owns: the package's public surface. Only constructors that "the other side
// (tests / a future CLI embedding) would use" are exported; internals do not leak.
export type { Host, NodeSpec } from "./dom.ts";
export { boot, type BootDeps, type Booted } from "./boot.ts";
export { createStore, type Store } from "./store.ts";
export { createSse, type Sse, type SseEvent, type SseHandlers } from "./sse.ts";
export { createStyleSwitch, type StyleSwitch } from "./style-switch.ts";
export { intentOf, type KeyLike } from "./keys.ts";
export {
  initialState,
  reduce,
  type ConnState,
  type ReaderIntent,
  type ReaderState,
} from "./state.ts";

export { REQUIRED_ANCHORS, missingAnchorsOf } from "./anchors.ts";
