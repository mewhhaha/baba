/** Iterative Tarjan traversal. Components are returned children first. */
export function stronglyConnected(
  count: number,
  successors: (id: number) => readonly number[],
  include?: (id: number) => boolean,
  cyclesOnly = false,
): number[][] {
  const components: number[][] = [];
  const index = new Uint32Array(count);
  const low = new Uint32Array(count);
  const active = new Uint8Array(count);
  const stack: number[] = [];
  const frames: { id: number; edges: readonly number[]; next: number }[] = [];
  let serial = 0;

  function enter(id: number) {
    const edges = successors(id);
    index[id] = low[id] = ++serial;
    active[id] = 1;
    stack.push(id);
    frames.push({ id, edges, next: 0 });
  }

  for (let root = 0; root < count; root++) {
    if (index[root] || (include && !include(root))) continue;
    enter(root);
    while (frames.length) {
      const frame = frames[frames.length - 1];
      const { id, edges } = frame;
      if (frame.next < edges.length) {
        const target = edges[frame.next++];
        if (!index[target]) enter(target);
        else if (active[target]) low[id] = Math.min(low[id], index[target]);
        continue;
      }

      frames.pop();
      if (frames.length) {
        const parent = frames[frames.length - 1].id;
        low[parent] = Math.min(low[parent], low[id]);
      }
      if (low[id] !== index[id]) continue;
      const component = stack.splice(stack.lastIndexOf(id)).reverse();
      for (const member of component) active[member] = 0;
      if (!cyclesOnly || component.length > 1 || edges.includes(id)) {
        components.push(component);
      }
    }
  }
  return components;
}
