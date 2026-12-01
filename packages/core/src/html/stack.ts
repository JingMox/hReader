// This layer owns: the LIFO stack traversal idiom; it doesn't know what the stack holds and doesn't change traversal order.

/**
 * Stack traversal that pushes while iterating. A `for` condition rather than
 * `while (stack.length > 0) { pop(); if (x === undefined) break; }`: in the latter that `break`
 * is unreachable — a dead branch for coverage, and it lies about there being a defense.
 */
export function* drainStack<T>(stack: T[]): Generator<T> {
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    yield item;
  }
}
