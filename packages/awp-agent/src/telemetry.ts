/**
 * OpenTelemetry GenAI Multi-Agent Observability for AWP Planes 1–3.
 *
 * Instruments:
 * - Plane 3 (`invoke_workflow`): experiments, cycles, red-team suites
 * - Plane 1 (`invoke_agent`, `execute_tool`): agent turns, LLM usage, cache_hit_ratio, tool calls
 * - Plane 2 (`policy_decision`): deterministic PolicyEngine evaluations
 *
 * Strictly gated on `OTEL_*` environment variables (or explicit exporter
 * registration). When disabled, operates as a zero-overhead no-op emitting
 * zero spans.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Allowed primitive attribute values per OpenTelemetry specification.
 */
export type OtelAttributeValue = string | number | boolean | string[] | number[] | boolean[];

/**
 * OpenTelemetry GenAI multi-agent span operation names across Planes 1–3.
 */
export type GenAiSpanName =
  | "invoke_workflow"
  | "invoke_agent"
  | "execute_tool"
  | "policy_decision";

/**
 * Recorded OpenTelemetry span in a portable W3C TraceContext representation.
 */
export interface OtelSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: GenAiSpanName | string;
  kind: "INTERNAL" | "CLIENT" | "SERVER";
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: { code: "UNSET" | "OK" | "ERROR"; message?: string };
  attributes: Record<string, OtelAttributeValue>;
  resource: Record<string, OtelAttributeValue>;
  events: Array<{
    name: string;
    timeUnixNano: string;
    attributes?: Record<string, OtelAttributeValue>;
  }>;
}

/**
 * Active span handle passed into traced blocks.
 */
export interface OtelSpanHandle {
  readonly enabled: boolean;
  readonly traceId?: string;
  readonly spanId?: string;
  setAttribute(key: string, value: OtelAttributeValue | undefined): void;
  setAttributes(attrs: Record<string, OtelAttributeValue | undefined>): void;
  addEvent(name: string, attributes?: Record<string, OtelAttributeValue>): void;
  setStatus(code: "OK" | "ERROR", message?: string): void;
}

/**
 * Pluggable OpenTelemetry span exporter interface.
 */
export interface OtelSpanExporter {
  readonly name: string;
  export(spans: OtelSpanRecord[]): Promise<void>;
  shutdown?(): Promise<void>;
}

interface SpanContext {
  traceId: string;
  spanId: string;
}

const spanContextStorage = new AsyncLocalStorage<SpanContext>();

const NOOP_SPAN_HANDLE: OtelSpanHandle = {
  enabled: false,
  setAttribute() {},
  setAttributes() {},
  addEvent() {},
  setStatus() {},
};

function randomHex(byteLength: number): string {
  return randomBytes(byteLength).toString("hex");
}

function nowUnixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function parseKeyValuePairs(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

/**
 * Determine whether OpenTelemetry tracing is enabled from `OTEL_*` environment variables.
 *
 * Returns `false` when `OTEL_SDK_DISABLED=true`, when `OTEL_TRACES_EXPORTER=none`,
 * or when no OTLP endpoint / traces exporter is configured.
 */
export function isOtelEnabledFromEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (env.OTEL_SDK_DISABLED?.toLowerCase() === "true") {
    return false;
  }
  const exporter = env.OTEL_TRACES_EXPORTER?.trim().toLowerCase();
  if (exporter === "none") {
    return false;
  }
  if (exporter && exporter.length > 0) {
    return true;
  }
  return Boolean(
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
      env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ||
      env.OTEL_EXPORTER_JSONL_PATH?.trim()
  );
}

/**
 * In-memory span exporter ideal for deterministic tests and in-process trace inspection.
 */
export class InMemorySpanExporter implements OtelSpanExporter {
  readonly name = "memory";
  private spans: OtelSpanRecord[] = [];

  async export(spans: OtelSpanRecord[]): Promise<void> {
    this.spans.push(...spans);
  }

  getFinishedSpans(): OtelSpanRecord[] {
    return [...this.spans];
  }

  reset(): void {
    this.spans = [];
  }
}

/**
 * JSONL file span exporter writing one JSON-serialized `OtelSpanRecord` per line.
 */
export class JsonlSpanExporter implements OtelSpanExporter {
  readonly name = "jsonl";
  private dirEnsured = false;

  constructor(private readonly filePath: string) {}

  async export(spans: OtelSpanRecord[]): Promise<void> {
    if (spans.length === 0) return;
    if (!this.dirEnsured) {
      await mkdir(dirname(this.filePath), { recursive: true });
      this.dirEnsured = true;
    }
    const payload = spans.map((s) => JSON.stringify(s)).join("\n") + "\n";
    await appendFile(this.filePath, payload, "utf-8");
  }
}

function toOtlpAnyValue(value: OtelAttributeValue): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return {
    arrayValue: {
      values: value.map((item) => toOtlpAnyValue(item)),
    },
  };
}

function toOtlpAttributes(
  attrs: Record<string, OtelAttributeValue>
): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: toOtlpAnyValue(value),
  }));
}

/**
 * Convert `OtelSpanRecord[]` into an OTLP/HTTP JSON `ExportTraceServiceRequest` payload.
 */
export function serializeOtlpTracePayload(
  spans: OtelSpanRecord[],
  serviceName = "awp-governance"
): Record<string, unknown> {
  const resourceAttrs: Record<string, OtelAttributeValue> = {
    "service.name": serviceName,
    ...(spans[0]?.resource ?? {}),
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes(resourceAttrs),
        },
        scopeSpans: [
          {
            scope: {
              name: "@agent-workspace/agent",
              version: "0.10.0",
            },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind === "CLIENT" ? 3 : s.kind === "SERVER" ? 2 : 1,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: toOtlpAttributes(s.attributes),
              events: s.events.map((ev) => ({
                name: ev.name,
                timeUnixNano: ev.timeUnixNano,
                ...(ev.attributes ? { attributes: toOtlpAttributes(ev.attributes) } : {}),
              })),
              status: {
                code: s.status.code === "OK" ? 1 : s.status.code === "ERROR" ? 2 : 0,
                ...(s.status.message ? { message: s.status.message } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

/**
 * OTLP/HTTP JSON span exporter posting standard `ExportTraceServiceRequest`
 * payloads to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`.
 */
export class OtlpHttpSpanExporter implements OtelSpanExporter {
  readonly name = "otlp-http";
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly serviceName: string;

  constructor(options: {
    endpoint: string;
    headers?: Record<string, string>;
    serviceName?: string;
  }) {
    this.endpoint = options.endpoint;
    this.headers = options.headers ?? {};
    this.serviceName = options.serviceName ?? "awp-governance";
  }

  async export(spans: OtelSpanRecord[]): Promise<void> {
    if (spans.length === 0) return;
    const body = JSON.stringify(serializeOtlpTracePayload(spans, this.serviceName));
    try {
      await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.headers,
        },
        body,
      });
    } catch {
      // Telemetry export failures must never crash institutional execution
    }
  }
}

/**
 * Options for configuring `AwpTelemetry`.
 */
export interface AwpTelemetryOptions {
  /** Override auto-detection from `OTEL_*` environment variables */
  enabled?: boolean;
  /** Service name attribute (`service.name`) */
  serviceName?: string;
  /** Additional resource attributes attached to every span */
  resourceAttributes?: Record<string, OtelAttributeValue>;
  /** Custom exporters overriding environment-configured exporters */
  exporters?: OtelSpanExporter[];
  /** Environment object to read `OTEL_*` variables from (defaults to `process.env`) */
  env?: Record<string, string | undefined>;
}

/**
 * OpenTelemetry GenAI multi-agent tracer for AWP Planes 1–3.
 */
export class AwpTelemetry {
  private enabled: boolean;
  private serviceName: string;
  private resourceAttributes: Record<string, OtelAttributeValue>;
  private exporters: OtelSpanExporter[];
  private pendingExports: Set<Promise<void>> = new Set();

  constructor(options: AwpTelemetryOptions = {}) {
    const env = options.env ?? process.env;
    this.serviceName = options.serviceName ?? env.OTEL_SERVICE_NAME ?? "awp-governance";
    this.resourceAttributes = {
      "service.name": this.serviceName,
      ...parseKeyValuePairs(env.OTEL_RESOURCE_ATTRIBUTES),
      ...(options.resourceAttributes ?? {}),
    };

    if (options.exporters !== undefined) {
      this.exporters = [...options.exporters];
      this.enabled = options.enabled ?? this.exporters.length > 0;
    } else {
      this.enabled = options.enabled ?? isOtelEnabledFromEnv(env);
      this.exporters = this.enabled ? this.buildEnvExporters(env) : [];
      if (this.exporters.length === 0 && options.enabled === undefined) {
        this.enabled = false;
      }
    }
  }

  private buildEnvExporters(env: Record<string, string | undefined>): OtelSpanExporter[] {
    const exporters: OtelSpanExporter[] = [];
    const requested = (env.OTEL_TRACES_EXPORTER ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const tracesEndpoint =
      env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
      (env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
        ? `${env.OTEL_EXPORTER_OTLP_ENDPOINT.trim().replace(/\/$/, "")}/v1/traces`
        : undefined);

    if (tracesEndpoint && (requested.length === 0 || requested.includes("otlp"))) {
      exporters.push(
        new OtlpHttpSpanExporter({
          endpoint: tracesEndpoint,
          headers: parseKeyValuePairs(env.OTEL_EXPORTER_OTLP_HEADERS),
          serviceName: this.serviceName,
        })
      );
    }

    const jsonlPath = env.OTEL_EXPORTER_JSONL_PATH?.trim();
    if (jsonlPath && (requested.length === 0 || requested.includes("jsonl"))) {
      exporters.push(new JsonlSpanExporter(jsonlPath));
    }

    if (requested.includes("memory")) {
      exporters.push(new InMemorySpanExporter());
    }

    if (requested.includes("console")) {
      exporters.push({
        name: "console",
        async export(spans) {
          for (const s of spans) {
            console.log(JSON.stringify(s));
          }
        },
      });
    }

    return exporters;
  }

  /** Whether span emission is currently active. */
  isEnabled(): boolean {
    return this.enabled && this.exporters.length > 0;
  }

  /** Return all registered exporters. */
  getExporters(): readonly OtelSpanExporter[] {
    return this.exporters;
  }

  /** Add an exporter at runtime and activate tracing. */
  addExporter(exporter: OtelSpanExporter): void {
    this.exporters.push(exporter);
    this.enabled = true;
  }

  private dispatchSpan(record: OtelSpanRecord): void {
    for (const exporter of this.exporters) {
      const p = Promise.resolve()
        .then(() => exporter.export([record]))
        .catch(() => {})
        .finally(() => {
          this.pendingExports.delete(p);
        });
      this.pendingExports.add(p);
    }
  }

  /**
   * Execute an async operation inside a parent-linked OpenTelemetry GenAI span.
   * When telemetry is disabled, executes `fn(NOOP_SPAN_HANDLE)` directly with zero spans emitted.
   */
  async withSpan<T>(
    name: GenAiSpanName | string,
    attributes: Record<string, OtelAttributeValue | undefined>,
    fn: (span: OtelSpanHandle) => Promise<T>,
    options?: { kind?: OtelSpanRecord["kind"] }
  ): Promise<T> {
    if (!this.isEnabled()) {
      return fn(NOOP_SPAN_HANDLE);
    }

    const parent = spanContextStorage.getStore();
    const traceId = parent?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const startMs = Date.now();
    const startNano = nowUnixNano();

    const attrs: Record<string, OtelAttributeValue> = {
      "gen_ai.operation.name": name,
    };
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) attrs[k] = v;
    }

    const events: OtelSpanRecord["events"] = [];
    let status: OtelSpanRecord["status"] = { code: "UNSET" };

    const handle: OtelSpanHandle = {
      enabled: true,
      traceId,
      spanId,
      setAttribute(key, value) {
        if (value !== undefined) attrs[key] = value;
      },
      setAttributes(map) {
        for (const [k, v] of Object.entries(map)) {
          if (v !== undefined) attrs[k] = v;
        }
      },
      addEvent(evName, evAttrs) {
        events.push({
          name: evName,
          timeUnixNano: nowUnixNano(),
          ...(evAttrs ? { attributes: evAttrs } : {}),
        });
      },
      setStatus(code, message) {
        status = { code, ...(message ? { message } : {}) };
      },
    };

    return spanContextStorage.run({ traceId, spanId }, async () => {
      try {
        const result = await fn(handle);
        if (status.code === "UNSET") {
          status = { code: "OK" };
        }
        return result;
      } catch (err) {
        status = {
          code: "ERROR",
          message: err instanceof Error ? err.message : String(err),
        };
        throw err;
      } finally {
        const endNano = nowUnixNano();
        this.dispatchSpan({
          traceId,
          spanId,
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          name,
          kind: options?.kind ?? "INTERNAL",
          startTimeUnixNano: startNano,
          endTimeUnixNano: endNano,
          durationMs: Math.max(0, Date.now() - startMs),
          status,
          attributes: attrs,
          resource: { ...this.resourceAttributes },
          events,
        });
      }
    });
  }

  /**
   * Emit a synchronous/instantaneous span (used for deterministic `policy_decision` hooks).
   */
  recordInstantSpan(
    name: GenAiSpanName | string,
    attributes: Record<string, OtelAttributeValue | undefined>,
    status: OtelSpanRecord["status"] = { code: "OK" }
  ): void {
    if (!this.isEnabled()) return;

    const parent = spanContextStorage.getStore();
    const traceId = parent?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const tsNano = nowUnixNano();

    const attrs: Record<string, OtelAttributeValue> = {
      "gen_ai.operation.name": name,
    };
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) attrs[k] = v;
    }

    this.dispatchSpan({
      traceId,
      spanId,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      name,
      kind: "INTERNAL",
      startTimeUnixNano: tsNano,
      endTimeUnixNano: tsNano,
      durationMs: 0,
      status,
      attributes: attrs,
      resource: { ...this.resourceAttributes },
      events: [],
    });
  }

  /** Flush all in-flight asynchronous span exports. */
  async flush(): Promise<void> {
    if (this.pendingExports.size > 0) {
      await Promise.all([...this.pendingExports]);
    }
  }

  /** Flush pending spans and shut down registered exporters. */
  async shutdown(): Promise<void> {
    await this.flush();
    for (const exporter of this.exporters) {
      await exporter.shutdown?.();
    }
  }
}

let activeGlobalTelemetry: AwpTelemetry | undefined;

/**
 * Configure or override the process-wide `AwpTelemetry` instance.
 */
export function configureGlobalTelemetry(telemetry: AwpTelemetry | undefined): void {
  activeGlobalTelemetry = telemetry;
}

/**
 * Obtain the active `AwpTelemetry` instance (auto-recomputing from `OTEL_*`
 * environment variables when no explicit global instance was registered).
 */
export function getGlobalTelemetry(): AwpTelemetry {
  if (activeGlobalTelemetry) {
    return activeGlobalTelemetry;
  }
  return new AwpTelemetry();
}
