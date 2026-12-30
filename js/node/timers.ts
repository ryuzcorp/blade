import { validateFunction } from "node:internal/errors";

export interface TimerOptions { signal?: AbortSignal; ref?: boolean }
interface NativeTimeout {
  readonly _idleTimeout: number;
  readonly _destroyed: boolean;
  ref(): this; unref(): this; hasRef(): boolean; refresh(): this; close(): this;
  [Symbol.toPrimitive](): number;
}
type Callback = (...args: unknown[]) => unknown;
interface Timers {
  setTimeout(callback: Callback, delay?: unknown): NativeTimeout;
  setInterval(callback: Callback, delay?: unknown): NativeTimeout;
  setImmediate(callback: Callback, ...args: unknown[]): NativeTimeout;
  clearTimeout(timer: unknown): void; clearInterval(timer: unknown): void; clearImmediate(timer: unknown): void;
  readonly promises: {
    setTimeout(delay?: number, value?: unknown, options?: TimerOptions): Promise<unknown>;
    setImmediate(value?: unknown, options?: TimerOptions): Promise<unknown>;
    setInterval(delay?: number, value?: unknown, options?: TimerOptions): AsyncIterableIterator<unknown>;
    scheduler: { wait(delay: number, options?: TimerOptions): Promise<void>; yield(): Promise<void> };
  };
}
const native = __ps_lib("node/timers", undefined, {
  warn: (text: string, name: string) => {
    (globalThis as { process?: { emitWarning?: (text: string, name: string) => void } }).process?.emitWarning?.(text, name);
  },
}) as Timers;
// A fired one-shot releases its number. Refreshing it allocates another arm,
// so clearing a saved, spent number cannot cancel the refreshed timeout.
class Timeout {
  #timer: NativeTimeout;
  #callback: Callback;
  #delay: unknown;
  #args: unknown[];
  #repeat: boolean;
  constructor(callback: Callback, delay: unknown, args: unknown[], repeat: boolean) {
    this.#callback = callback;
    this.#delay = delay;
    this.#args = args;
    this.#repeat = repeat;
    this.#timer = this.#start();
    this.#delay = this.#timer._idleTimeout;
  }
  #start(): NativeTimeout {
    return native[this.#repeat ? "setInterval" : "setTimeout"](() => {
      Reflect.apply(this.#callback, this, this.#args);
    }, this.#delay);
  }
  refresh(): this {
    if (!this.#timer._destroyed) this.#timer.refresh();
    else {
      const referenced = this.hasRef();
      this.#timer = this.#start();
      if (!referenced) this.#timer.unref();
    }
    return this;
  }
  ref(): this { this.#timer.ref(); return this; }
  unref(): this { this.#timer.unref(); return this; }
  hasRef(): boolean { return this.#timer.hasRef(); }
  close(): this {
    native.clearTimeout(this.#timer);
    return this;
  }
  [Symbol.toPrimitive](): number { return +this.#timer; }
  [Symbol.dispose](): void { this.close(); }
}
export function setTimeout(callback: Callback, delay?: unknown, ...args: unknown[]): Timeout {
  validateFunction(callback, "callback");
  return new Timeout(callback, delay, args, false);
}
export function setInterval(callback: Callback, delay?: unknown, ...args: unknown[]): Timeout {
  validateFunction(callback, "callback");
  return new Timeout(callback, delay, args, true);
}
export function clearTimeout(timer: unknown): void {
  if (timer instanceof Timeout) timer.close();
  else native.clearTimeout(timer);
}
export function clearInterval(timer: unknown): void { clearTimeout(timer); }
export const { setImmediate, clearImmediate, promises } = native;
for (const key of Object.getOwnPropertySymbols(native.setTimeout)) {
  Object.defineProperty(setTimeout, key, Object.getOwnPropertyDescriptor(native.setTimeout, key)!);
}
const timers = { ...native, setTimeout, clearTimeout, setInterval, clearInterval };
Object.defineProperty(timers, "promises", Object.getOwnPropertyDescriptor(native, "promises")!);
export default timers;
