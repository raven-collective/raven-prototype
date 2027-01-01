// The web app's stand-in for Tauri's IPC. Raven's interface talks to its engines through
// named commands and events; here JavaScript answers them, so the interface is the same one
// the desktop app runs.

export type CommandArgs = Record<string, unknown> | Uint8Array | undefined;
export interface CommandOptions {
  headers?: Record<string, string>;
}
// Each command reads the arguments the interface sends it (lib/audio.ts, lib/video.ts and the like).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CommandHandler = (args: any, options?: CommandOptions) => unknown;

const handlers = new Map<string, CommandHandler>();
const listeners = new Map<string, Set<(event: { event: string; id: number; payload: never }) => void>>();

export function registerCommands(commands: Record<string, CommandHandler>) {
  for (const [name, handler] of Object.entries(commands)) handlers.set(name, handler);
}

export function hasCommand(name: string) {
  return handlers.has(name);
}

export async function invoke<T>(name: string, args?: CommandArgs, options?: CommandOptions): Promise<T> {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`“${name}” needs the Raven desktop app.`);
  return (await handler(args ?? {}, options)) as T;
}

export async function listen<T>(event: string, handler: (event: { event: string; id: number; payload: T }) => void): Promise<() => void> {
  const set = listeners.get(event) ?? new Set();
  listeners.set(event, set);
  // A listener of its own each time, so the same function registered twice is told twice.
  const entry = (value: { event: string; id: number; payload: never }) => handler(value);
  set.add(entry);
  return () => set.delete(entry);
}

export function emit(event: string, payload?: unknown): Promise<void> {
  for (const handler of [...(listeners.get(event) ?? [])]) handler({ event, id: 0, payload: payload as never });
  return Promise.resolve();
}

/** The header a raw-bytes command carries its details in. */
export function headerJson(options: CommandOptions | undefined, name: string): Record<string, unknown> {
  try {
    return JSON.parse(options?.headers?.[name] ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}
