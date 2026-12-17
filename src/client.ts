// The SDK. It keeps a copy of every flag in memory, kept current over a
// server-sent-events stream, and evaluates flags locally: no network call per
// check, and the app keeps working on the last known flags if the server goes away.

import { evaluate, type Context, type Detail, type Flag, type Json, type Lookup, type Segment } from "./flag";
import type { Change, Snapshot } from "./store";

export interface ClientOptions {
  sdkKey?: string;
  /** First reconnect delay; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
}

/** `false` as a fallback means the flag is a boolean, not that it is always false. */
type Widen<T> = T extends boolean ? boolean : T extends string ? string : T extends number ? number : T;

export class FlagClient implements Lookup {
  private flags = new Map<string, Flag>();
  private segments = new Map<string, Segment>();
  private readonly listeners = new Set<(key: string) => void>();
  private readonly counts = new Map<string, Map<number | null, number>>();
  private controller: AbortController | null = null;
  private closed = false;
  private resolveReady!: () => void;
  private failures = 0;
  /** Resolves once the first full set of flags has arrived. */
  readonly ready: Promise<void>;
  /** The sequence number of the last change applied. */
  sequence = 0;

  constructor(private readonly baseUrl: string, private readonly options: ClientOptions = {}) {
    this.ready = new Promise((resolve) => (this.resolveReady = resolve));
  }

  start(): Promise<void> {
    void this.connect();
    return this.ready;
  }

  close(): void {
    this.closed = true;
    this.controller?.abort();
  }

  flag(key: string): Flag | undefined {
    return this.flags.get(key);
  }

  segment(key: string): Segment | undefined {
    return this.segments.get(key);
  }

  /** The flag's value for this user, or `fallback` if the flag is missing or broken. */
  variation<T extends Json>(key: string, context: Context, fallback: T): Widen<T> {
    const detail = this.detail(key, context);
    return (detail.variation === null ? fallback : detail.value) as Widen<T>;
  }

  /** The value with the variation index and the reason it was chosen. */
  detail(key: string, context: Context): Detail {
    const flag = this.flags.get(key);
    const detail: Detail = flag ? evaluate(flag, context, this) : { value: null, variation: null, reason: { kind: "ERROR", error: "FLAG_NOT_FOUND" } };
    const perFlag = this.counts.get(key) ?? new Map<number | null, number>();
    perFlag.set(detail.variation, (perFlag.get(detail.variation) ?? 0) + 1);
    this.counts.set(key, perFlag);
    return detail;
  }

  /** How often each variation of each flag was served since the last call: for exposure reporting. */
  takeCounts(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const [key, perFlag] of this.counts) {
      out[key] = Object.fromEntries([...perFlag].map(([variation, n]) => [variation === null ? "fallback" : String(variation), n]));
    }
    this.counts.clear();
    return out;
  }

  /** Called with a flag's key whenever it (or a segment it might use) changes. */
  onChange(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async connect(): Promise<void> {
    while (!this.closed) {
      this.controller = new AbortController();
      try {
        const response = await fetch(`${this.baseUrl}/sdk/stream`, {
          headers: { accept: "text/event-stream", ...(this.options.sdkKey ? { authorization: `Bearer ${this.options.sdkKey}` } : {}) },
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`stream failed with ${response.status}`);
        await this.read(response.body);
      } catch {
        // Fall through to the retry below; an abort from close() ends the loop.
      }
      if (this.closed) return;
      this.failures++;
      const base = Math.min((this.options.retryMs ?? 500) * 2 ** (this.failures - 1), this.options.maxRetryMs ?? 30_000);
      await new Promise((resolve) => setTimeout(resolve, base / 2 + Math.random() * (base / 2)));
    }
  }

  /** Parses the event stream: blank-line separated events of `field: value` lines. */
  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = value;
          else if (field === "data") data.push(value);
        }
        if (data.length) this.handle(event, JSON.parse(data.join("\n")));
      }
    }
  }

  private handle(event: string, data: unknown): void {
    if (event === "put") {
      const snapshot = data as Snapshot;
      const before = new Set([...this.flags.keys()]);
      this.flags = new Map(Object.entries(snapshot.flags));
      this.segments = new Map(Object.entries(snapshot.segments));
      this.sequence = snapshot.sequence;
      this.failures = 0;
      this.resolveReady();
      // After a reconnect, anything may have changed while we were away.
      for (const key of new Set([...before, ...this.flags.keys()])) this.notify(key);
    } else if (event === "patch") {
      const change = data as Change;
      if (change.kind === "flag") {
        if (change.data) this.flags.set(change.key, change.data);
        else this.flags.delete(change.key);
        this.notify(change.key);
      } else {
        if (change.data) this.segments.set(change.key, change.data);
        else this.segments.delete(change.key);
        for (const key of this.flags.keys()) this.notify(key);
      }
      this.sequence++;
    }
  }

  private notify(key: string): void {
    for (const listener of this.listeners) listener(key);
  }
}
