import type { IPCClient } from "@nimbus-dev/client";

export interface StubClientOptions {
  readonly results?: Record<string, unknown>;
  readonly errors?: Record<string, Error>;
}

export class StubIpcClient {
  private readonly handlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly options: StubClientOptions;
  public readonly calls: Array<{ method: string; params: unknown }> = [];
  public disconnected = false;

  constructor(options: StubClientOptions = {}) {
    this.options = options;
  }

  connect(): Promise<void> {
    this.disconnected = false;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnected = true;
    return Promise.resolve();
  }

  /** Records the call at call time; a configured error (or no configured result) REJECTS. */
  call<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params });
    const err = this.options.errors?.[method];
    if (err !== undefined) {
      return Promise.reject(err);
    }
    if (this.options.results && method in this.options.results) {
      return Promise.resolve(this.options.results[method] as T);
    }
    return Promise.reject(new Error(`StubIpcClient: no result configured for method "${method}"`));
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    let set = this.handlers.get(method);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
  }

  emit(method: string, params: unknown): void {
    const set = this.handlers.get(method);
    if (set === undefined) {
      return;
    }
    for (const h of set) {
      h(params);
    }
  }

  offNotification(method: string, handler: (params: unknown) => void): void {
    this.handlers.get(method)?.delete(handler);
  }

  private readonly closeHandlers = new Set<(err: Error) => void>();

  onClose(handler: (err: Error) => void): void {
    this.closeHandlers.add(handler);
  }

  offClose(handler: (err: Error) => void): void {
    this.closeHandlers.delete(handler);
  }

  /** The gateway goes away, as the transport reports it. */
  close(): void {
    for (const h of new Set(this.closeHandlers)) {
      h(new Error("IPC connection closed"));
    }
  }

  asClient(): IPCClient {
    return this as unknown as IPCClient;
  }
}
