// The built-in classes by name. No class of an app can have a name with a dollar sign.
const _SYSTEM: Record<string, unknown> = {};
interface CronTrigger { to: string; cron: string }
interface SystemConfig {
  consumers: { to: string; consumer: ConsumerConfig }[];
  crons: CronTrigger[];
}
let _config: SystemConfig;

// Runs one of the worker's handlers, as js/bindings.ts has them, and returns what it answers.
const _callWorker = async (to: string, method: "scheduled" | "queue", ...args: unknown[]): Promise<unknown> => {
  const { head, payload } = await _call((id: number) => { _sendText({ t: "req", id, to, kind: "event", method }, _encode(args)); });
  return _decode(await _textOf(head, payload));
};
