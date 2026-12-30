// Without Node globals, Worker timers return numeric ids. Keep the VM's
// original functions private so internal timers use the same clock in either mode.
const _webTimers = {
  setTimeout(...args: Parameters<StartTimer>): number { return setTimeout(...args); },
  setInterval(...args: Parameters<StartTimer>): number { return setInterval(...args); },
  clearTimeout(...[id]: [number | null]): void { if (id != null) clearTimeout(id); },
  clearInterval(...[id]: [number | null]): void { if (id != null) clearInterval(id); },
};

// Workerd's public handle survives refresh(), but its numeric id belongs to
// one arm only. Bless's node:timers owns scheduling, context and validation.
type NativeTimers = typeof import("node:timers");
const _nodeTimers = (timers: NativeTimers) => {
  class Timeout {
    #arm: ReturnType<NativeTimers["setTimeout"]>;
    #schedule: () => ReturnType<NativeTimers["setTimeout"]>;
    constructor(start: NativeTimers["setTimeout"], callback: TimerFn, delay: number, args: unknown[]) {
      const run = typeof callback === "function" ? () => Reflect.apply(callback, this, args) : callback;
      this.#schedule = () => start(run, delay);
      this.#arm = this.#schedule();
    }
    ref(): this { this.#arm.ref(); return this; }
    unref(): this { this.#arm.unref(); return this; }
    hasRef(): boolean { return this.#arm.hasRef(); }
    close(): this { this.#arm.close(); return this; }
    refresh(): this {
      const ref = this.hasRef();
      this.close();
      this.#arm = this.#schedule();
      if (!ref) this.unref();
      return this;
    }
    [Symbol.toPrimitive](): number { return Number(this.#arm); }
    [Symbol.dispose](): void { this.close(); }
  }
  return {
    setImmediate: timers.setImmediate, clearImmediate: timers.clearImmediate,
    setTimeout: function setTimeout(callback: TimerFn, delay: number, ...args: unknown[]) {
      return new Timeout(timers.setTimeout, callback, delay, args);
    },
    setInterval: function setInterval(callback: TimerFn, delay: number, ...args: unknown[]) {
      return new Timeout(timers.setInterval, callback, delay, args);
    },
    clearTimeout: function clearTimeout(id: unknown) {
      timers.clearTimeout(id instanceof Timeout ? Number(id) : id);
    },
    clearInterval: function clearInterval(id: unknown) {
      timers.clearInterval(id instanceof Timeout ? Number(id) : id);
    },
  };
};
