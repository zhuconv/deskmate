// One agent process spoken to with ACP: JSON-RPC 2.0, one message per line on its stdin and stdout.
import { spawn, type ChildProcess, type ExitResult } from "process";

/** An error the other side sent back, or one to send back to it. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** Registers what to do if the agent takes its request back before it is answered (`$/cancel_request`: codex-acp
 * does so with a question still open when Codex's turn ends). */
export type OnWithdrawn = (then: () => void) => void;

interface Waiting {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Message {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AcpConnection {
  private readonly child: ChildProcess;
  private nextId = 0;
  private readonly waiting = new Map<number, Waiting>();
  /** The agent's requests still being answered, by id: what to do if it takes one back. */
  private readonly answering = new Map<string, () => void>();
  private readonly errLines: string[] = [];
  /** How the process ended, once it has. */
  ended: ExitResult | null = null;
  onNotification: (method: string, params: unknown) => void = () => undefined;
  /** Answers the agent's requests: what it resolves with goes back as the result, what it throws as the error. */
  onRequest: (method: string, params: unknown, onWithdrawn: OnWithdrawn) => Promise<unknown> = async (method) => {
    throw new RpcError(-32601, `${method} is not supported`);
  };
  onExit: (result: ExitResult) => void = () => undefined;

  /** Starts the process in `cwd`; throws what `spawn` throws (a command the app may not run, one that isn't there). */
  constructor(command: string, args: string[], cwd: string) {
    this.child = spawn(command, args, { stdin: "pipe", lines: true, cwd });
    this.child.on("stdout", (line) => this.receive(line));
    this.child.on("stderr", (line) => {
      this.errLines.push(line);
      if (this.errLines.length > 60) this.errLines.shift();
    });
    this.child.on("exit", (result) => this.exited(result));
  }

  get pid(): number {
    return this.child.pid;
  }

  /** The last lines the agent wrote to stderr, for an error message. */
  stderrTail(lines = 4): string {
    return this.errLines.filter((l) => l.trim()).slice(-lines).join("\n");
  }

  request<T>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    if (this.ended) return Promise.reject(new Error("the agent has exited"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
          this.waiting.delete(id);
          reject(new Error(`${method} got no answer in ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs)
        : null;
      this.waiting.set(id, { method, resolve: resolve as (r: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  kill() {
    if (!this.ended) this.child.kill();
  }

  private send(message: Message) {
    if (this.ended) return;
    try {
      this.child.write(JSON.stringify(message) + "\n");
    } catch {
      // EPIPE: the process is going; its exit settles what waits.
    }
  }

  private receive(line: string) {
    if (!line.trim()) return;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      // Not ACP: an adapter's own log line on stdout.
      this.errLines.push(line);
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) void this.answer(message.id, message.method, message.params);
      else if (message.method === "$/cancel_request") this.withdrawn(message.params);
      else this.onNotification(message.method, message.params);
      return;
    }
    const waiting = typeof message.id === "number" ? this.waiting.get(message.id) : undefined;
    if (!waiting) return;
    this.waiting.delete(message.id as number);
    if (waiting.timer) clearTimeout(waiting.timer);
    if (message.error) {
      const error = message.error;
      waiting.reject(new RpcError(error.code ?? -32603, error.message || `${waiting.method} failed`, error.data));
    } else {
      waiting.resolve(message.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown) {
    let then: (() => void) | null = null;
    this.answering.set(String(id), () => then?.());
    try {
      const result = await this.onRequest(method, params, (callback) => { then = callback; });
      this.send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const rpc = error instanceof RpcError ? error : new RpcError(-32603, String((error as Error)?.message ?? error));
      this.send({ jsonrpc: "2.0", id, error: { code: rpc.code, message: rpc.message, data: rpc.data } });
    } finally {
      this.answering.delete(String(id));
    }
  }

  /** The agent took a request back that is still being answered. */
  private withdrawn(params: unknown) {
    const id = (params as { requestId?: unknown } | null)?.requestId;
    if (typeof id === "number" || typeof id === "string") this.answering.get(String(id))?.();
  }

  private exited(result: ExitResult) {
    this.ended = result;
    const why = result.error ?? (result.signal ? `killed by ${result.signal}` : `exit code ${result.code ?? "?"}`);
    for (const [, waiting] of this.waiting) {
      if (waiting.timer) clearTimeout(waiting.timer);
      waiting.reject(new Error(`the agent exited (${why})`));
    }
    this.waiting.clear();
    this.onExit(result);
  }
}
