type ZipMode = "shortest" | "longest" | "strict";
interface ZipOptions { mode?: ZipMode; padding?: Iterable<unknown> }
const _zipMode = (options: { mode?: ZipMode }): ZipMode => {
  const mode = options.mode ?? "shortest";
  if (mode !== "shortest" && mode !== "longest" && mode !== "strict") throw new TypeError("Invalid iterator zip mode");
  return mode;
};
const _zipResult = (result: unknown): void => {
  if (result === null || (typeof result !== "object" && typeof result !== "function")) throw new TypeError("Iterator result is not an object");
};
const _zip = (sources: Iterable<Iterable<unknown>>, mode: ZipMode, padding?: Iterable<unknown>, keys?: string[]): IteratorObject<unknown> => {
  const iterators: Iterator<unknown>[] = [];
  const done: boolean[] = [];
  let paddingValues: unknown[] = [];
  const closeAll = (preserveError: boolean): void => {
    let failed = false;
    let firstError: unknown;
    for (let i = iterators.length - 1; i >= 0; i--) {
      if (done[i]) continue;
      done[i] = true;
      try {
        const close = iterators[i].return;
        if (close != null) _zipResult(close.call(iterators[i]));
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
    if (failed && !preserveError) throw firstError;
  };
  const step = (i: number, readValue: boolean): unknown => {
    try {
      const result = iterators[i].next();
      _zipResult(result);
      done[i] = Boolean(result.done);
      return done[i] || !readValue ? undefined : result.value;
    } catch (error) {
      done[i] = true;
      throw error;
    }
  };
  function* rows(): Generator<unknown> {
    let failed = false;
    try {
      while (iterators.length) {
        const values: unknown[] = [];
        let finished = 0;
        for (let i = 0; i < iterators.length; i++) {
          const value = done[i] ? undefined : step(i, true);
          if (done[i]) {
            finished++;
            if (mode === "shortest") return;
            if (mode === "strict") {
              if (i > 0) throw new TypeError("Iterators have different lengths");
              for (let j = 1; j < iterators.length; j++) {
                step(j, false);
                if (!done[j]) throw new TypeError("Iterators have different lengths");
              }
              return;
            }
          }
          values.push(done[i] ? paddingValues[i] : value);
        }
        if (finished === iterators.length) return;
        yield keys ? Object.assign(Object.create(null), Object.fromEntries(keys.map((key, i) => [key, values[i]]))) : values;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      closeAll(failed);
    }
  }
  try {
    for (const source of sources) {
      iterators.push(source[Symbol.iterator]());
      done.push(false);
    }
    if (mode === "longest" && padding !== undefined) paddingValues = Iterator.from(padding).take(iterators.length).toArray();
    return rows();
  } catch (error) {
    closeAll(true);
    throw error;
  }
};
Object.defineProperties(Iterator, {
  zip: {
    configurable: true, writable: true,
    value: function zip(sources: Iterable<Iterable<unknown>>, options: ZipOptions = {}): IteratorObject<unknown> {
      const mode = _zipMode(options);
      return _zip(sources, mode, options.padding);
    },
  },
  zipKeyed: {
    configurable: true, writable: true,
    value: function zipKeyed(sources: Record<string, Iterable<unknown>>, options: { mode?: ZipMode; padding?: Record<string, unknown> } = {}): IteratorObject<unknown> {
      const mode = _zipMode(options);
      const padding = options.padding;
      const keys: string[] = [];
      function* values(): Generator<Iterable<unknown>> {
        for (const key of Object.keys(sources)) {
          const source = sources[key];
          if (source === undefined) continue;
          keys.push(key);
          yield source;
        }
      }
      function* paddingValues(): Generator<unknown> {
        for (const key of keys) yield padding?.[key];
      }
      return _zip(values(), mode, paddingValues(), keys);
    },
  },
});
