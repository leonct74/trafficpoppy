// The collector Lambda: one handler behind a Function URL that both serves t.js and
// ingests events (DESIGN.md §2 — no API Gateway). Payload format 2.0.
//
// The event-handling logic is split from the AWS wiring: handleEvent() takes an injected
// Store + deps and is unit-tested; the exported `handler` builds the real DynamoStore once
// per cold start and delegates to it.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { randomBytes } from "node:crypto";
import { isDoNotTrack, normalize, type RawEvent } from "./core";
import { ingest, type IngestDeps, type SiteConfig } from "./ingest";
import { DynamoStore, type Store } from "./store";
import { trackerHeaders, trackerScript } from "./tracker";

/** The slice of a Lambda Function URL (payload v2) request we use. */
interface FunctionUrlEvent {
  rawPath?: string;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string; sourceIp?: string; userAgent?: string } };
  body?: string;
  isBase64Encoded?: boolean;
}

interface LambdaResponse {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

// CORS is owned ENTIRELY by the Function URL's Cors config (see infra/template.ts) — the
// handler must NOT emit its own CORS headers. When both do, the response carries a
// DUPLICATE Access-Control-Allow-Origin, which browsers hard-reject: curl works, but every
// real visitor's beacon dies silently. (Live lesson from the first ollydigital.com install.)
const noContent = (): LambdaResponse => ({ statusCode: 204 });

/**
 * Reconstruct the origin the request arrived on — where t.js should POST back.
 *
 * Behind the True Reach CloudFront tier the Function URL sees CloudFront's Host, not the
 * owner's custom domain — the distribution passes the real public hostname in the static
 * origin header `x-tp-host` (set in the edge template). Preferring it keeps t.js posting
 * first-party, which is the whole point of that tier.
 */
function originOf(event: FunctionUrlEvent): string {
  const host =
    event.headers?.["x-tp-host"] ?? event.headers?.["host"] ?? event.headers?.["Host"] ?? "";
  const proto = event.headers?.["x-forwarded-proto"] ?? "https";
  return host ? `${proto}://${host}` : "";
}

/**
 * The visitor's address — an input to the daily visitor code and nothing else; it is never
 * stored (ingest.ts).
 *
 * Behind the CloudFront tier the connection comes from Amazon's own server, so `sourceIp`
 * names that server: hashing it counted one person once per server and merged different
 * people behind the same one (live, 2026-12-23). CloudFront appends the address it was
 * really called from to X-Forwarded-For, so the visitor is the LAST entry once AWS's own
 * server is set aside. Anything before it was sent by the visitor and proves nothing. On
 * the plain Function URL the header is not believed at all: the connection is the visitor.
 */
function visitorIp(event: FunctionUrlEvent): string {
  const connection = event.requestContext?.http?.sourceIp ?? "";
  if (!event.headers?.["x-tp-host"]) return connection;
  const chain = (event.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a && a !== connection);
  return chain[chain.length - 1] ?? connection;
}

function readBody(event: FunctionUrlEvent): RawEvent {
  if (!event.body) return {};
  const text = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as RawEvent) : {};
  } catch {
    return {};
  }
}

export interface HandlerDeps extends Omit<IngestDeps, "store"> {
  store: Store;
}

/**
 * The pure(ish) request handler: route, serve t.js, or ingest an event. Never leaks whether
 * a hit was counted, capped, or opted-out — every ingest answer is a bare 204, so the
 * public endpoint gives an abuser nothing to probe. Errors are swallowed to 204 too: a
 * collector must never turn a visitor's page into a console error.
 */
export async function handleEvent(event: FunctionUrlEvent, deps: HandlerDeps): Promise<LambdaResponse> {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";

  if (method === "OPTIONS") return noContent();

  if (method === "GET" && (path === "/t.js" || path === "/t.js/")) {
    return { statusCode: 200, headers: trackerHeaders(), body: trackerScript(originOf(event)) };
  }

  if (method === "POST" && (path === "/e" || path === "/e/")) {
    try {
      const headers = event.headers ?? {};
      const ev = normalize(readBody(event), {
        userAgent: headers["user-agent"] ?? event.requestContext?.http?.userAgent,
        doNotTrack: isDoNotTrack(headers),
        // Present only when CloudFront (True Reach tier) fronted the request.
        country: headers["cloudfront-viewer-country"],
      });
      if (ev) {
        const ip = visitorIp(event);
        const ua = headers["user-agent"] ?? event.requestContext?.http?.userAgent ?? "";
        await ingest(ev, ip, ua, deps);
      }
    } catch {
      /* never surface collector errors to the visitor's page */
    }
    return noContent();
  }

  return { statusCode: 404, body: "" };
}

// --- real AWS wiring (built once per cold start) ------------------------------------------

let cachedStore: Store | null = null;
function store(): Store {
  if (cachedStore) return cachedStore;
  const tableName = process.env.TABLE_NAME;
  if (!tableName) throw new Error("TABLE_NAME env is not set");
  cachedStore = new DynamoStore(new DynamoDBClient({}), tableName);
  return cachedStore;
}

const DEFAULT_DAILY_CAP = 100_000;

// The owner's per-site settings — the §6b salt window and the §7e goals — cached briefly
// so the hot path doesn't pay a registry read per beacon. 60s staleness on a 1–7 DAY
// setting is invisible; on a freshly added goal it means the owner may press their own
// button once before it starts counting, which the app's setup screen says out loud.
const CONFIG_TTL_MS = 60_000;
const configCache = new Map<string, { value: SiteConfig; freshUntil: number }>();
async function cachedSiteConfig(siteId: string): Promise<SiteConfig> {
  const hit = configCache.get(siteId);
  if (hit && hit.freshUntil > Date.now()) return hit.value;
  const value = await store().getSiteConfig(siteId);
  configCache.set(siteId, { value, freshUntil: Date.now() + CONFIG_TTL_MS });
  return value;
}

export async function handler(event: FunctionUrlEvent): Promise<LambdaResponse> {
  const deps: HandlerDeps = {
    store: store(),
    now: () => new Date(),
    freshSalt: () => randomBytes(16).toString("hex"),
    dailyCap: Number(process.env.DAILY_CAP ?? DEFAULT_DAILY_CAP) || DEFAULT_DAILY_CAP,
    getSiteConfig: cachedSiteConfig,
  };
  return handleEvent(event, deps);
}
