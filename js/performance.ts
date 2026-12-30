// User Timing runs on the same clock as Date.now(). Neither observer delivery
// nor a library's timerify() can expose time spent inside a turn.
const _timingToken = Symbol();
const _timingLimit = 1024;
const _timingNow = Date.now;
const _timestamp = (field: string, value: number): number => {
  const time = Number(value);
  if (time < 0) throw new TypeError("The " + field + " cannot be negative.");
  return time;
};

interface MarkOptions { startTime?: number; detail?: unknown }
interface MeasureOptions { start?: number | string; end?: number | string; duration?: number; detail?: unknown }

class PerformanceEntry {
  #name: string;
  #type: string;
  #start: number;
  #duration: number;
  constructor(...[token, name, type, start, duration]: [symbol, string, string, number, number]) {
    if (token !== _timingToken) throw new TypeError("Illegal constructor");
    this.#name = name;
    this.#type = type;
    this.#start = start;
    this.#duration = duration;
  }
  get name(): string { return this.#name; }
  get entryType(): string { return this.#type; }
  get startTime(): number { return this.#start; }
  get duration(): number { return this.#duration; }
  toJSON(): object {
    return { name: this.#name, entryType: this.#type, startTime: this.#start, duration: this.#duration };
  }
}

class PerformanceMark extends PerformanceEntry {
  #detail: unknown;
  constructor(...[name, options]: [string, MarkOptions?]) {
    _checkConstructorInit("PerformanceMark", arguments.length, options, "Options");
    const start = options?.startTime;
    super(_timingToken, String(name), "mark", start === undefined ? _timingNow() : _timestamp("startTime", start), 0);
    this.#detail = structuredClone(options?.detail);
  }
  get detail(): unknown { return this.#detail ?? null; }
  toJSON(): object { return { ...super.toJSON(), detail: this.#detail }; }
}

class PerformanceMeasure extends PerformanceEntry {
  #detail: unknown;
  constructor(...[token, name, start, duration, detail]: [symbol, string, number, number, unknown]) {
    super(token, name, "measure", start, duration);
    this.#detail = structuredClone(detail);
  }
  get detail(): unknown { return this.#detail ?? null; }
  toJSON(): object { return { ...super.toJSON(), detail: this.#detail }; }
}

class PerformanceResourceTiming extends PerformanceEntry {}
class PerformanceNodeTiming extends PerformanceEntry {
  constructor(...[token]: [symbol]) { super(token, "node", "node", 0, 0); }
  get nodeStart(): number { return 0; }
  get v8Start(): number { return 0; }
  get bootstrapComplete(): number { return 0; }
  get environment(): number { return 0; }
  get loopStart(): number { return 0; }
  get loopExit(): number { return 0; }
  get idleTime(): number { return 0; }
  get uvMetricsInfo() { return { loopCount: 0, events: 0, eventsWaiting: 0 }; }
  toJSON(): object {
    return { ...super.toJSON(), nodeStart: 0, v8Start: 0, bootstrapComplete: 0, environment: 0,
      loopStart: 0, loopExit: 0, idleTime: 0, uvMetricsInfo: this.uvMetricsInfo };
  }
}

class EventCounts {
  constructor(...[token]: [symbol]) {
    if (token !== _timingToken) throw new TypeError("Illegal constructor");
  }
  get size(): number { return 0; }
  get(_type: string): undefined { return undefined; }
  has(_type: string): boolean { return false; }
  entries(): IterableIterator<string[]> { return [][Symbol.iterator](); }
  keys(): IterableIterator<string> { return [][Symbol.iterator](); }
  values(): IterableIterator<number> { return [][Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(): void {}
}

class PerformanceObserverEntryList {
  constructor() { throw new TypeError("Illegal constructor"); }
  getEntries(): PerformanceEntry[] { return []; }
  getEntriesByName(): PerformanceEntry[] { return []; }
  getEntriesByType(): PerformanceEntry[] { return []; }
}
// Workerd accepts observation requests but does not queue records.
class PerformanceObserver {
  static get supportedEntryTypes(): string[] { return ["mark", "measure"]; }
  constructor(..._args: [unknown]) {
    if (!arguments.length) throw new TypeError("Failed to construct 'PerformanceObserver': constructor parameter 1 is not of type 'Value'.");
  }
  observe(): void {}
  disconnect(): void {}
  takeRecords(): PerformanceEntry[] { return []; }
}
_bindingMethods(PerformanceObserver);

const _windowTiming = new Set((
  "navigationStart unloadEventStart unloadEventEnd redirectStart redirectEnd fetchStart domainLookupStart " +
  "domainLookupEnd connectStart connectEnd secureConnectionStart requestStart responseStart responseEnd domLoading " +
  "domInteractive domContentLoadedEventStart domContentLoadedEventEnd domComplete loadEventStart loadEventEnd"
).split(" "));

class Performance extends EventTarget {
  #entries: (PerformanceMark | PerformanceMeasure)[] = [];
  #counts = new EventCounts(_timingToken);
  #node = new PerformanceNodeTiming(_timingToken);
  constructor(...[token]: [symbol]) {
    super();
    if (token !== _timingToken) throw new TypeError("Illegal constructor");
  }
  get timeOrigin(): number { return 0; }
  now(): number { return _timingNow(); }
  toJSON(): object { return { timeOrigin: 0 }; }
  get eventCounts(): EventCounts { return this.#counts; }
  get nodeTiming(): PerformanceNodeTiming { return this.#node; }
  eventLoopUtilization() { return { idle: 0, active: 0, utilization: 0 }; }
  timerify<T extends Function>(fn: T): T {
    if (typeof fn !== "function") throw new TypeError("Failed to execute 'timerify' on 'Performance': parameter 1 is not of type 'function'.");
    return fn;
  }
  markResourceTiming(): void {}
  clearResourceTimings(): void {}
  setResourceTimingBufferSize(): void {}

  getEntries(): PerformanceEntry[] { return this.#entries.slice(); }
  getEntriesByType(type: string): PerformanceEntry[] {
    if (!arguments.length) throw new TypeError("Failed to execute 'getEntriesByType' on 'Performance': parameter 1 is not of type 'string'.");
    type = String(type);
    return this.#entries.filter(entry => entry.entryType === type);
  }
  getEntriesByName(name: string, type?: string): PerformanceEntry[] {
    if (!arguments.length) throw new TypeError("Failed to execute 'getEntriesByName' on 'Performance': parameter 1 is not of type 'string'.");
    name = String(name);
    if (type !== undefined) type = String(type);
    return this.#entries.filter(entry => entry.name === name && (type === undefined || entry.entryType === type));
  }
  clearMarks(name?: string): void { this.#clear("mark", name); }
  clearMeasures(name?: string): void { this.#clear("measure", name); }
  #clear(type: string, name?: string): void {
    if (name !== undefined) name = String(name);
    this.#entries = this.#entries.filter(entry => entry.entryType !== type || (name !== undefined && entry.name !== name));
  }
  #record<T extends PerformanceMark | PerformanceMeasure>(entry: T): T {
    if (this.#entries.length === _timingLimit) this.#entries.shift();
    this.#entries.push(entry);
    return entry;
  }
  mark(name: string, options?: MarkOptions): PerformanceMark {
    if (!arguments.length) throw new TypeError("Failed to execute 'mark' on 'Performance': parameter 1 is not of type 'string'.");
    if (options != null && typeof options !== "object" && typeof options !== "function") {
      throw new TypeError("Failed to execute 'mark' on 'Performance': parameter 2 is not of type 'Options'.");
    }
    return this.#record(new PerformanceMark(name, options));
  }
  #resolve(field: string, input: string | number): number {
    if (typeof input !== "string") return _timestamp(field, input);
    // Workerd resolves duplicate names in insertion order.
    const mark = this.#entries.find(entry => entry.entryType === "mark" && entry.name === input);
    if (mark) return mark.startTime;
    if (_windowTiming.has(input)) {
      throw new TypeError('Cannot convert "' + input + '" to a timestamp: PerformanceTiming attributes exist only in a Window.');
    }
    throw new DOMException('The mark "' + input + '" does not exist.', "SyntaxError");
  }
  measure(name: string, options?: string | MeasureOptions, endMark?: string): PerformanceMeasure {
    if (!arguments.length) throw new TypeError("Failed to execute 'measure' on 'Performance': parameter 1 is not of type 'string'.");
    name = String(name);
    let start = 0, end = _timingNow(), detail;
    if (options && typeof options === "object") {
      if (endMark !== undefined) throw new TypeError("measure() cannot take both an options object and an end mark.");
      const { start: from, end: to, duration } = options;
      if (from === undefined && to === undefined && (duration !== undefined || options.detail !== undefined)) {
        throw new TypeError("The measure options must include start or end.");
      }
      if (from !== undefined && to !== undefined && duration !== undefined) {
        throw new TypeError("The measure options cannot include start, end and duration together.");
      }
      if (to !== undefined) end = this.#resolve("end", to);
      if (from !== undefined) start = this.#resolve("start", from);
      if (duration !== undefined) {
        const length = _timestamp("duration", duration);
        if (to === undefined) end = start + length;
        else start = end - length;
      }
      detail = options.detail;
    } else {
      if (endMark !== undefined) end = this.#resolve("end", String(endMark));
      if (options != null) start = this.#resolve("start", String(options));
    }
    return this.#record(new PerformanceMeasure(_timingToken, name, start, Math.max(0, end - start), detail));
  }
}
for (const ctor of [Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure, PerformanceObserver,
  PerformanceObserverEntryList, PerformanceResourceTiming, PerformanceNodeTiming, EventCounts]) _bindingClass(ctor);
const _performance = new Performance(_timingToken);
