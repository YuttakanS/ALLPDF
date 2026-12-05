// Phase 1H: break down the main-thread long tasks of a Chrome trace (shared by the probes).

export const TRACE_CATEGORIES = [
  'toplevel',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'v8.execute',
  'blink.user_timing',
  'disabled-by-default-v8.cpu_profiler',
];

/**
 * Self time per trace event name and per JS function inside each main-thread task
 * longer than `taskMs`. `startMs` of a task is on the trace clock relative to `originTs`
 * (microseconds, e.g. a `performance.mark` in the trace) when given.
 */
export function analyzeTrace(json, taskMs = 50, originTs = null) {
  const events = json.traceEvents ?? json;
  const threadNames = new Map();
  for (const e of events) {
    if (e.ph === 'M' && e.name === 'thread_name') threadNames.set(`${e.pid}:${e.tid}`, e.args.name);
  }
  // The renderer main thread with the most events is the page's
  const perThread = new Map();
  for (const e of events) {
    const k = `${e.pid}:${e.tid}`;
    if (threadNames.get(k) === 'CrRendererMain') perThread.set(k, (perThread.get(k) ?? 0) + 1);
  }
  const main = [...perThread.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const onMain = events.filter((e) => `${e.pid}:${e.tid}` === main);
  const complete = onMain
    .filter((e) => e.ph === 'X' && typeof e.dur === 'number')
    .sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const longTasks = complete.filter((e) => e.name === 'RunTask' && e.dur > taskMs * 1000);

  // CPU profile samples of the main thread
  const samples = [];
  const nodes = new Map();
  const profileIds = new Set(onMain.filter((e) => e.name === 'Profile').map((e) => e.id));
  let time = null;
  for (const e of events) {
    if (e.name === 'Profile' && profileIds.has(e.id)) time = e.args.data.startTime;
    if (e.name !== 'ProfileChunk' || !profileIds.has(e.id)) continue;
    const cpu = e.args.data.cpuProfile ?? {};
    for (const n of cpu.nodes ?? []) nodes.set(n.id, n);
    const deltas = e.args.data.timeDeltas ?? [];
    (cpu.samples ?? []).forEach((id, i) => {
      time += deltas[i] ?? 0;
      samples.push({ ts: time, id });
    });
  }
  samples.sort((a, b) => a.ts - b.ts);
  const frameName = (n) => {
    const cf = n.callFrame;
    const file = (cf.url ?? '').split('/').pop() || '(native)';
    return `${cf.functionName || '(anonymous)'} ${file}:${cf.lineNumber + 1}`;
  };

  const longest = complete
    .filter((e) => e.name === 'RunTask')
    .map((e) => Math.round(e.dur / 100) / 10)
    .sort((a, b) => b - a)
    .slice(0, 5);
  const tasks = longTasks.map((task) => {
    const end = task.ts + task.dur;
    // Self time per event name (nested complete events inside the task)
    const inside = complete.filter((e) => e !== task && e.ts >= task.ts && e.ts + e.dur <= end);
    const self = new Map();
    const stack = [];
    for (const e of inside) {
      while (stack.length && stack[stack.length - 1].ts + stack[stack.length - 1].dur <= e.ts)
        stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) self.set(parent, (self.get(parent) ?? parent.dur) - e.dur);
      if (!self.has(e)) self.set(e, e.dur);
      stack.push(e);
    }
    const byName = new Map();
    for (const [e, us] of self) {
      const label =
        e.name === 'FunctionCall' || e.name === 'EventDispatch' || e.name === 'TimerFire'
          ? `${e.name}(${e.args?.data?.type ?? e.args?.data?.functionName ?? ''})`
          : e.name;
      byName.set(label, (byName.get(label) ?? 0) + us);
    }
    // JS: self and inclusive sample time per function
    const inTask = samples.filter((s) => s.ts >= task.ts && s.ts <= end);
    const selfFn = new Map();
    const inclFn = new Map();
    for (let i = 0; i < inTask.length; i++) {
      const s = inTask[i];
      const dt = (inTask[i + 1]?.ts ?? Math.min(end, s.ts + 100)) - s.ts;
      const node = nodes.get(s.id);
      if (!node) continue;
      const name = frameName(node);
      selfFn.set(name, (selfFn.get(name) ?? 0) + dt);
      const seen = new Set();
      for (let n = node; n; n = n.parent ? nodes.get(n.parent) : undefined) {
        const fname = frameName(n);
        if (seen.has(fname)) continue;
        seen.add(fname);
        inclFn.set(fname, (inclFn.get(fname) ?? 0) + dt);
      }
    }
    const top = (m, k) =>
      [...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, k)
        .map(([name, us]) => [name, Math.round(us / 100) / 10]);
    const hasChange = inside.some(
      (e) => e.name === 'EventDispatch' && e.args?.data?.type === 'change'
    );
    return {
      ms: Math.round(task.dur / 100) / 10,
      ...(originTs !== null ? { startMs: Math.round((task.ts - originTs) / 100) / 10 } : {}),
      containsInputChange: hasChange,
      events: top(byName, 12),
      jsSelf: top(selfFn, 15),
      jsInclusive: top(inclFn, 30).filter(
        ([name]) => !name.startsWith('(root)') && !name.startsWith('(program)')
      ),
    };
  });
  return { longestTasksMs: longest, longTasks: tasks };
}

/** Timestamp (µs, trace clock) of the first `performance.mark(name)` in a trace. */
export function markTs(json, name) {
  const events = json.traceEvents ?? json;
  return (
    events.find((e) => e.name === name && (e.cat ?? '').includes('blink.user_timing'))?.ts ?? null
  );
}
