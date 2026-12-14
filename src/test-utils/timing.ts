import { expect } from 'vitest';

/**
 * CPU time of `times` calls of `fn`, in µs. Unlike the wall clock, it leaves
 * out the time a busy machine gives to other processes. Process-wide: vitest's
 * default forks pool runs one test file per process.
 */
function cpu(fn: () => unknown, times: number): number {
  const start = process.cpuUsage();
  for (let i = 0; i < times; i++) fn();
  const { user, system } = process.cpuUsage(start);
  return user + system;
}

export interface LinearTimeOptions {
  /**
   * How many times bigger the large input is. Default 32: linear code measures
   * about 1 or less, a quadratic up to 32. The small input's fixed cost per call
   * counts `factor` times, so it hides a slow large call that doesn't outweigh it.
   */
  factor?: number;
  /** Largest accepted median ratio. Default 4, as in query-failure.test.ts. */
  maxRatio?: number;
  /** Least CPU time of the longer side of a counted sample, in ms. Default 20; a shorter one only sizes the next. */
  minSampleMs?: number;
}

/**
 * Asserts the work `make(size)` returns grows roughly linearly in `size`,
 * whatever the machine's speed or load. Each sample times equal work in CPU
 * time: the input of `factor * n` called `reps` times against the input of
 * `n` called `factor * reps` times. The median ratio of 5 samples, taken in
 * turn, stays under `maxRatio`; there is no bound in ms. `make` builds the
 * input outside the timing.
 *
 * The fastest wall-clock time per call at each size, which this
 * replaces, reached 40x for linear code against a bound of 24 at a load
 * average of 36–157 on 10 cores.
 *
 * Keep `factor * n` small: a backtracking regex can be cubic or worse, and a
 * synchronous call can't be interrupted. A sample starts at one call and only
 * repeats it while it takes under `minSampleMs`, so a regression's slow call
 * runs about 5 times and fails in seconds, not hangs.
 */
export function expectLinearTime(make: (size: number) => () => unknown, n: number, options: LinearTimeOptions = {}): void {
  const { factor = 32, maxRatio = 4, minSampleMs = 20 } = options;
  const smallCall = make(n);
  const largeCall = make(n * factor);
  const ratios: number[] = [];
  let reps = 1;
  let warmups = 0;
  let over = 0;
  // Stops once the median of 5 is decided: 3 samples on one side of the bound.
  while (over < 3 && ratios.length - over < 3) {
    const large = cpu(largeCall, reps);
    const small = cpu(smallCall, factor * reps);
    const took = Math.max(large, small) / 1000;
    if (took < minSampleMs) {
      reps = Math.ceil((reps * 1.2 * minSampleMs) / Math.max(took, minSampleMs / 1000));
    } else if (warmups < (reps === 1 ? 2 : 1)) {
      // The first full sample warms up (JIT, a growing heap): it measured up to
      // 5x for linear code. With a single large call, so did the second.
      warmups++;
    } else {
      const ratio = large / Math.max(small, 1);
      ratios.push(ratio);
      if (ratio >= maxRatio) over++;
    }
  }
  const median = [...ratios].sort((a, b) => a - b)[Math.floor(ratios.length / 2)];
  expect(
    median,
    `size ${n * factor} ${reps} times took ${median.toFixed(1)}x the CPU time of size ${n} ${factor * reps} times (median of ${ratios.map((r) => r.toFixed(1)).join(', ')})`,
  ).toBeLessThan(maxRatio);
}
