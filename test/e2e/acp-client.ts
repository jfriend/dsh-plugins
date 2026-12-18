/**
 * Minimal ACP v1 client that drives `dsh --profile acp` over JSON-RPC stdio.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export interface AcpClientOptions {
  /** dsh executable. Defaults to `dsh` on PATH. */
  dshBin?: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export class AcpClient {
  readonly notifications: unknown[] = [];
  readonly stderr: string[] = [];
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private timeoutMs: number;

  constructor(opts: AcpClientOptions) {
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.child = spawn(opts.dshBin ?? "dsh", ["--profile", "acp"], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (d: Buffer) => this.stderr.push(d.toString()));
    createInterface({ input: this.child.stdout }).on("line", (line) =>
      this.onLine(line),
    );
    this.child.on("exit", (code) => {
      for (const p of this.pending.values())
        p.reject(new Error(`dsh exited with code ${code}`));
      this.pending.clear();
    });
  }

  private send(msg: Record<string, unknown>): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(m.id as number);
      if (!p) return;
      this.pending.delete(m.id as number);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
      return;
    }
    if (m.id !== undefined && typeof m.method === "string") {
      // Server-to-client request: allow permission prompts, reject the rest.
      if (m.method === "session/request_permission") {
        const params = m.params as {
          options: { optionId: string; kind: string }[];
        };
        const opt =
          params.options.find((o) => o.kind.startsWith("allow")) ??
          params.options[0];
        this.send({
          id: m.id as number,
          result: { outcome: { outcome: "selected", optionId: opt?.optionId } },
        });
      } else {
        this.send({
          id: m.id as number,
          error: { code: -32601, message: "not supported by test client" },
        });
      }
      return;
    }
    this.notifications.push(m);
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `ACP ${method} timed out\n${this.stderr.join("").slice(-4000)}`,
          ),
        );
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  initialize(): Promise<unknown> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
  }

  async newSession(cwd: string): Promise<string> {
    const r = await this.request<{ sessionId: string }>("session/new", {
      cwd,
      mcpServers: [],
    });
    return r.sessionId;
  }

  prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
    return this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  async closeSession(sessionId: string): Promise<void> {
    try {
      await this.request("session/close", { sessionId });
    } catch {
      /* closing is best effort; the process exit flushes persistence */
    }
  }

  /** Close stdin and wait for dsh to exit. */
  async shutdown(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 10_000);
      this.child.on("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
