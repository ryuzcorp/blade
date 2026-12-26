// Type checking only: never embedded in the binary (`scripts/js.sh` leaves it out).
// Each line states that BLADE's class or function is assignable to Cloudflare's
// type of the same name. What does not conform yet is listed below, sorted, with
// what is missing; nothing here is faked with a cast.

import type * as CF from "@cloudflare/workers-types";

const checkByteLengthQueuingStrategy: typeof CF.ByteLengthQueuingStrategy = ByteLengthQueuingStrategy;
const checkCountQueuingStrategy: typeof CF.CountQueuingStrategy = CountQueuingStrategy;
declare const objectId: DurableObjectId;
const checkDurableObjectId: CF.DurableObjectId = objectId;
declare const state: DurableObjectState;
const checkState: Pick<CF.DurableObjectState, "id" | "props" | "exports" | "waitUntil"> = state;
declare const context: WorkerContext;
const checkContext: Pick<CF.ExecutionContext, "props" | "exports" | "waitUntil" | "passThroughOnException"> = context;
const checkScheduler: typeof CF.scheduler = scheduler;
const checkSetInterval: typeof CF.setInterval = setInterval;
const checkSetTimeout: typeof CF.setTimeout = setTimeout;
const checkStructuredClone: typeof CF.structuredClone = structuredClone;

// Reports the checks as one suite: every line above is used here.
export const conformance: unknown[] = [
  checkByteLengthQueuingStrategy, checkCountQueuingStrategy, checkDurableObjectId, checkState, checkContext, checkScheduler,
  checkSetInterval, checkSetTimeout, checkStructuredClone,
];

// What does not conform yet, sorted: names with what is missing.
// AbortController: dispatchEvent takes BLADE's Event, which lacks returnValue/srcElement/isTrusted/cancelBubble.
// AbortSignal: same Event mismatch as AbortController.
// Blob: stream() lacks [Symbol.asyncIterator] at the type level; bits/options are loosely typed.
// clearInterval: does not take null.
// clearTimeout: does not take null.
// CloseEvent: missing returnValue/srcElement/isTrusted/cancelBubble.
// CompressionStream: readable lacks [Symbol.asyncIterator] at the type level; no brotli.
// console: only log/info/debug/warn/error; Cloudflare also has assert/clear/count/debug/table/time/....
// CryptoKey: constructor takes BLADE's KeyAlgorithm and unknown usages; Cloudflare types both.
// CustomEvent: detail is unknown; Cloudflare's is generic.
// D1Database: no dump; sessions ignore their constraint; exec takes any SQL.
// D1PreparedStatement: bind takes unknown; first/raw/all answer unknown rows; success is boolean, not true.
// DecompressionStream: readable lacks [Symbol.asyncIterator] at the type level; no brotli.
// DOMException: legacy codes also sit on the prototype, which Cloudflare omits.
// DurableObject: instances lack fetch (subclasses add it); ctx is BLADE's own.
// DurableObjectNamespace: no jurisdiction; get takes only DurableObjectId.
// DurableObjectState: storage, facets, WebSockets and blockConcurrencyWhile have different types.
// DurableObjectStub: fetch takes string | Request; no connect; RPC methods are per-class and untyped.
// ErrorEvent: message/filename/lineno/colno/error are unknown or loosely typed.
// Event: missing returnValue/srcElement/isTrusted/cancelBubble; composedPath may hold null.
// EventTarget: not generic over an event map; listeners are loosely typed.
// ExecutionContext: no mapVirtualHost, tracing or abort.
// fetch: only http/https string | Request; Cloudflare takes RequestInfo | URL.
// File: name/lastModified are loosely typed.
// FixedLengthStream: readable lacks [Symbol.asyncIterator] at the type level; length is unknown.
// FormData: names/values are unknown; no other methods differ.
// Headers: the VM's own; missing getAll/getSetCookie/forEach/entries and the rest.
// IdentityTransformStream: readable lacks [Symbol.asyncIterator] at the type level; two strategies, not one.
// KVNamespace: get answers unknown, not string | null; keys and options are loosely typed.
// MessageEvent: data/origin/ports are unknown or loosely typed.
// performance: only timeOrigin/now; Cloudflare also has toJSON and the rest.
// Queue: no metrics; send/sendBatch take unknown bodies and loose options.
// R2Bucket: head/get/list/put/multipart shapes differ; custom metadata and ranges are loosely typed.
// R2Object: checksums lack toJSON; httpMetadata/customMetadata are loose records.
// ReadableStream: chunks are unknown; readable lacks [Symbol.asyncIterator] at the type level.
// Request: no cf/credentials/integrity/mode; signal is always an AbortSignal.
// Response: no extra init fields; webSocket is BLADE's own.
// ScheduledController: cron/scheduledTime are unknown; no CF base fields.
// SqlStorageCursor: Cloudflare's is generic; rows are unknown.
// TextDecoder: missing encoding/fatal/ignoreBOM; label/options loosely typed.
// TextDecoderStream: missing encoding; init loosely typed.
// TextEncoder: missing encodeInto/encoding.
// TextEncoderStream: missing encoding.
// TransformStream: sides are unknown; readable lacks [Symbol.asyncIterator] at the type level.
// URL: only href; Cloudflare also has canParse/parse/createObjectURL/revokeObjectURL.
// URLSearchParams: missing size/append/delete/get and the rest; init is not an iterable of iterables.
// WebSocket: server-side only (accept/send/close/serializeAttachment); no client constructor.
// WebSocketPair: indexed ends with BLADE's server class.
// WritableStream: chunks and reasons are unknown.
// queueMicrotask: takes TimerFn; Cloudflare takes Function.
// subtle: methods take unknown algorithms/keys/data; timingSafeEqual is Workers-only.
// crypto: a plain object, not a Crypto instance; getRandomValues takes any view.
// DurableObjectId: no jurisdiction shown; name is string | undefined.
