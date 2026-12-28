export const INVOKE_CHANNEL = "anvil:invoke";
export const EVENT_CHANNEL = "anvil:event";
export const MENU_EVENT = "anvil:menu";
export const DAEMON_EVENT = "anvil:daemon-status";

export interface InvokeEvent<Frame, Sender> {
  readonly senderFrame: Frame | null;
  readonly sender: Sender;
}

export interface InvokeTarget<Frame, Sender> {
  handle(
    channel: string,
    listener: (
      event: InvokeEvent<Frame, Sender>,
      ...args: unknown[]
    ) => Promise<unknown>,
  ): void;
}

export type InvokeHandler<Sender> = (
  args: Record<string, unknown>,
  sender: Sender,
) => unknown;

export interface InvokeOptions<Frame, Sender> {
  ipc: InvokeTarget<Frame, Sender>;
  trusted: (frame: Frame | null) => boolean;
  handlers: Record<string, InvokeHandler<Sender>>;
}

function argsOf(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("command arguments must be an object");
  }
  return Object.fromEntries(Object.entries(raw));
}

export function handleInvokes<Frame, Sender>({
  ipc,
  trusted,
  handlers,
}: InvokeOptions<Frame, Sender>): void {
  ipc.handle(INVOKE_CHANNEL, async (event, command, args) => {
    if (!trusted(event.senderFrame)) {
      throw new Error("Anvil answers only its own page");
    }
    const handler =
      typeof command === "string" && Object.hasOwn(handlers, command)
        ? handlers[command]
        : undefined;
    if (!handler) {
      throw new Error(
        `Anvil has no command ${typeof command === "string" ? command : typeof command}`,
      );
    }
    return await handler(argsOf(args), event.sender);
  });
}

export interface EventReceiver {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

export function sendEvent(
  target: EventReceiver,
  name: string,
  payload: unknown,
): void {
  if (!target.isDestroyed()) {
    target.send(EVENT_CHANNEL, name, payload);
  }
}

const OPENABLE = new Set(["http:", "https:", "mailto:"]);

export function openableUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    return OPENABLE.has(new URL(raw).protocol) ? raw : null;
  } catch {
    return null;
  }
}
