// This layer: recomputes "the (parent digest, same-tag sibling ordinal) a node would get when injected in the document"; no ID assignment, no IO.

import type { HtmlNode } from "./constants";
import { HASH_SEED, mixHex } from "./hash";
import { childSlots } from "./slots";
import { drainStack } from "./stack";

/**
 * The fragment root element's **original position in the document**: `replace` uses it so that "unchanged
 * subtrees recompute their original IDs" (annotation anchors aren't lost). The two fields are exactly the
 * inputs the injector needs to compute `digest`, so injecting the fragment with the target node's two values
 * makes every level's `digest` chain bit-identical to normalize's — levels whose content didn't change get
 * their original ID back.
 */
export interface InjectSeed {
  /** The parent node's path digest. */
  readonly parentDigest: number;
  /** Same-tag sibling ordinal within the parent's `children`. */
  readonly siblingIndex: number;
}

/** The document root's seed: no parent, and nobody's sibling. normalize's root is exactly this. */
export const ROOT_SEED: InjectSeed = { parentDigest: HASH_SEED, siblingIndex: -1 };

interface SeedTask extends InjectSeed {
  readonly node: HtmlNode;
}

/** The child node's digest input: an element continues its own digest; document doesn't participate in digests (same accounting as the injector's `enterNode`). */
const childDigestOf = (task: SeedTask): number =>
  task.node.kind === "element"
    ? mixHex(`${task.node.tag}#${String(task.siblingIndex)}`, task.parentDigest)
    : task.parentDigest;

const pushSeedTasks = (task: SeedTask, stack: SeedTask[]): void => {
  const children =
    task.node.kind === "element" || task.node.kind === "document" ? task.node.children : [];
  const slots = childSlots(children);
  const parentDigest = childDigestOf(task);
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    const slot = slots[index];
    if (child !== undefined && slot !== undefined) {
      stack.push({ node: child, parentDigest, siblingIndex: slot.siblingIndex });
    }
  }
};

/**
 * Recompute the seed a node would get if injected in the document; returns `undefined` if not found.
 * Walks the same pre-order + the same `childSlots` table as `injectNodeIds`, otherwise the ID `replace`
 * computes would drift from normalize's. The caller (`ops/patch-node/apply.ts`'s `replaceScopeOf`) passes a
 * `target` just located inside `root`, so traversal always hits; `undefined` only merges types with a
 * `replace` root target's `seed: undefined` — an unreachable path.
 */
export const injectSeedOf = (root: HtmlNode, target: HtmlNode): InjectSeed | undefined => {
  const stack: SeedTask[] = [{ node: root, ...ROOT_SEED }];
  for (const task of drainStack(stack)) {
    if (task.node === target) {
      return { parentDigest: task.parentDigest, siblingIndex: task.siblingIndex };
    }
    pushSeedTasks(task, stack);
    // Defensive fallback (only mutation proof shows it's unreachable): the caller's `target` is a node just located in the same `root`,
    // so pre-order traversal always hits; `undefined` only merges types with "root target has no seed" (`ops/patch-node/apply.ts`'s `replaceScopeOf`).
    /* v8 ignore start */
  }
  return undefined;
};
/* v8 ignore stop */
