// Explicit-state BFS model checker for finite-state interleaving models.
// Guarantees shortest-path counterexamples.

export function explore({
  name,
  initialState,
  serialize,
  transitions,
  invariants,
  maxStates = 250_000,
}) {
  const startMs = Date.now();
  const visited = new Map();
  const queue = [];

  const initKey = serialize(initialState);
  visited.set(initKey, { parentKey: null, action: null, state: initialState });
  queue.push({ key: initKey, state: initialState, depth: 0 });

  let head = 0;
  let totalTransitions = 0;
  let maxDepth = 0;
  const violations = new Map();

  const reconstructTrace = (key) => {
    const steps = [];
    let cur = key;
    while (cur !== null) {
      const node = visited.get(cur);
      if (node.action !== null) steps.push(node.action);
      cur = node.parentKey;
    }
    return steps.reverse();
  };

  const checkInvariants = (key, state) => {
    for (const inv of invariants) {
      if (violations.has(inv.name)) continue;
      const err = inv.check(state);
      if (err) {
        violations.set(inv.name, {
          name: inv.name,
          message: err,
          trace: reconstructTrace(key),
          state,
        });
      }
    }
  };

  checkInvariants(initKey, initialState);

  let truncated = false;
  while (head < queue.length) {
    const { key, state, depth } = queue[head++];
    if (depth > maxDepth) maxDepth = depth;

    for (const { action, nextState } of transitions(state)) {
      totalTransitions++;
      const nextKey = serialize(nextState);
      if (visited.has(nextKey)) continue;
      if (visited.size >= maxStates) {
        truncated = true;
        break;
      }
      visited.set(nextKey, { parentKey: key, action, state: nextState });
      checkInvariants(nextKey, nextState);
      queue.push({ key: nextKey, state: nextState, depth: depth + 1 });
    }
    if (truncated) break;
  }

  return {
    name,
    statesExplored: visited.size,
    transitionsExplored: totalTransitions,
    maxDepth,
    truncated,
    elapsedMs: Date.now() - startMs,
    violations: [...violations.values()],
  };
}
