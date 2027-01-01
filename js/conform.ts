// Type checking only: never embedded in the binary (`scripts/js.sh` leaves it out).
// Each line states that BLADE's class or function is assignable to Cloudflare's
// type of the same name. What does not conform yet is listed below, sorted, with
// what is missing; nothing here is faked with a cast.

import type * as CF from "@cloudflare/workers-types";

const checkAbortController: typeof CF.AbortController = AbortController;
const checkAbortSignal: typeof CF.AbortSignal = AbortSignal;
const checkTextDecoder: typeof CF.TextDecoder = TextDecoder;
const checkTextEncoder: typeof CF.TextEncoder = TextEncoder;
const checkURLSearchParams: typeof CF.URLSearchParams = URLSearchParams;
const checkURLPattern: typeof CF.URLPattern = URLPattern;
declare const url: URL;
const checkURL: CF.URL = url;
declare const file: File;
const checkFile: CF.File = file;
const checkFormData: typeof CF.FormData = FormData;
const checkBlob: typeof CF.Blob = Blob;
const checkCompressionStream: typeof CF.CompressionStream = CompressionStream;
const checkDecompressionStream: typeof CF.DecompressionStream = DecompressionStream;
const checkFixedLengthStream: typeof CF.FixedLengthStream = FixedLengthStream;
const checkIdentityTransformStream: typeof CF.IdentityTransformStream = IdentityTransformStream;
const checkReadableStream: typeof CF.ReadableStream = ReadableStream;
const checkWritableStream: typeof CF.WritableStream = WritableStream;
const checkDigestStream: new (algorithm: string | CF.SubtleCryptoHashAlgorithm) => CF.DigestStream = crypto.DigestStream;
const checkWithEnv: typeof CF.CloudflareWorkersModule.withEnv = withEnv;
const checkTransformStream: typeof CF.TransformStream = TransformStream;
const checkTextEncoderStream: typeof CF.TextEncoderStream = TextEncoderStream;
const checkTextDecoderStream: typeof CF.TextDecoderStream = TextDecoderStream;
declare const ai: Ai;
const checkAi: Pick<CF.Ai, "aiGatewayLogId"> = ai;
const checkByteLengthQueuingStrategy: typeof CF.ByteLengthQueuingStrategy = ByteLengthQueuingStrategy;
const checkCountQueuingStrategy: typeof CF.CountQueuingStrategy = CountQueuingStrategy;
declare const cryptoKey: CryptoKey;
const checkCryptoKey: CF.CryptoKey = cryptoKey;
const checkSubtle: CF.SubtleCrypto = crypto.subtle;
const checkCrypto: Omit<CF.Crypto, "DigestStream"> = crypto;
declare const objectId: DurableObjectId;
const checkDurableObjectId: CF.DurableObjectId = objectId;
type NamespaceIds = Pick<CF.DurableObjectNamespace, "idFromName" | "idFromString" | "newUniqueId">;
declare const namespace: DurableObjectNamespace;
const checkNamespace: NamespaceIds & {
  jurisdiction(...args: Parameters<CF.DurableObjectNamespace["jurisdiction"]>): NamespaceIds;
} = namespace;
declare const cursor: Cursor<Record<string, SqlStorageValue>>;
const checkCursor: CF.SqlStorageCursor<Record<string, CF.SqlStorageValue>> = cursor;
declare const state: DurableObjectState;
const checkState: Omit<CF.DurableObjectState, "facets" | "getWebSockets" | "container"> & {
  facets: Pick<CF.DurableObjectFacets, "abort" | "delete" | "clone">;
} = state;
declare const container: DurableObjectContainer;
const checkContainer: Pick<CF.Container, "running" | "images" | "start" | "monitor" | "destroy" | "signal" | "setInactivityTimeout" | "snapshotContainer"> = container;
const checkSql: CF.SqlStorage = state.storage.sql;
const checkSyncKv: CF.SyncKvStorage = state.storage.kv;
declare const transaction: DurableObjectTransaction;
const checkTransaction: CF.DurableObjectTransaction = transaction;
const checkStorage: CF.DurableObjectStorage = state.storage;
const checkFacetGet: (...args: Parameters<CF.DurableObjectFacets["get"]>) => Pick<RpcStub, "fetch"> = state.facets.get;
declare const context: WorkerContext;
const checkContext: Pick<CF.ExecutionContext, "props" | "exports" | "waitUntil" | "passThroughOnException"> = context;
declare const objectStub: ReturnType<typeof _makeStub>;
const checkObjectStub: Pick<CF.DurableObjectStub, "id" | "name"> = objectStub;
// A provider rewrites methods and getters to promise-like results, including the
// callable result of invoking a remote function. The target's nominal brand stays private.
type RpcSurface = Pick<Promise<unknown>, "then" | "catch" | "finally"> & Disposable;
declare const remoteHandle: RemoteHandle;
const checkRpcPromise: RpcSurface = remoteHandle();
const checkRpcProperty: RpcSurface = _rpcProperty({ head: { t: "req" } }, "value");
const checkRpcHandle: Disposable = remoteHandle.dup();
declare const r2Object: R2Object;
const checkR2Checksums: CF.R2Checksums = r2Object.checksums;
const checkR2Object: CF.R2Object = r2Object;
declare const bucket: ReturnType<typeof _r2Bucket>;
const checkR2Bucket: Omit<CF.R2Bucket, "get" | "put"> = bucket;
declare const headers: Headers;
const checkHeaders: Omit<CF.Headers, "getAll" | "forEach"> = headers;
const checkBody: typeof CF.Body = Body;
declare const request: Request;
const checkRequest: Pick<CF.Request, "url" | "method" | "integrity" | "keepalive" | "bodyUsed"> = request;
declare const response: Response;
const checkResponse: Pick<CF.Response, "url" | "status" | "statusText" | "ok" | "redirected" | "bodyUsed"> = response;
type SocketSurface = Pick<CF.Socket, "closed" | "opened" | "protocol" | "secureTransport" | "upgraded" | "close"> & {
  readonly readable: Pick<CF.Socket["readable"], "locked" | "cancel">;
  readonly writable: Pick<CF.Socket["writable"], "locked" | "abort" | "close">;
  startTls(...args: Parameters<CF.Socket["startTls"]>): SocketSurface;
};
const checkStubConnect: (...args: Parameters<CF.DurableObjectStub["connect"]>) => SocketSurface = objectStub.connect;
const checkServiceConnect: typeof checkStubConnect = _makeServiceStub("worker", "").connect;
type SocketMembers = Omit<CF.WebSocket, "onopen" | "onclose" | "onmessage" | "onerror">;
const checkWebSocket: new (...args: ConstructorParameters<typeof CF.WebSocket>) => SocketMembers = WebSocket;
const checkAutoResponse: typeof CF.WebSocketRequestResponsePair = WebSocketRequestResponsePair;
const checkWebSocketPair: new () => { 0: SocketMembers; 1: SocketMembers } = WebSocketPair;
const checkScheduler: typeof CF.scheduler = scheduler;
const checkSetInterval: typeof CF.setInterval = setInterval;
const checkSetTimeout: typeof CF.setTimeout = setTimeout;
const checkClearTimeout: typeof CF.clearTimeout = _webTimers.clearTimeout;
const checkClearInterval: typeof CF.clearInterval = _webTimers.clearInterval;
const checkReportError: typeof CF.reportError = _reportError;
const checkErrorEvent: new (...args: ConstructorParameters<typeof CF.ErrorEvent>) =>
  Pick<CF.ErrorEvent, "message" | "filename" | "lineno" | "colno" | "error"> = _ErrorEvent;
const checkMessageEvent: new (...args: ConstructorParameters<typeof CF.MessageEvent>) =>
  Pick<CF.MessageEvent, "data" | "origin" | "lastEventId"> = _MessageEvent;
const checkEventSource: new (...args: ConstructorParameters<typeof CF.EventSource>) =>
  Pick<CF.EventSource, "readyState" | "withCredentials" | "url" | "close"> = EventSource;
const checkPerformance: Omit<CF.Performance, keyof CF.EventTarget> = _performance;
declare const loaderCode: LoaderCode;
const checkLoaderCode: Pick<CF.WorkerLoaderWorkerCode, "compatibilityDate" | "compatibilityFlags" | "mainModule" | "limits"> = loaderCode;
const checkStructuredClone: typeof CF.structuredClone = structuredClone;
declare const htmlTokens: [Doctype, Comment, DocumentEnd];
const checkHTMLTokens: [CF.Doctype, CF.Comment, CF.DocumentEnd] = htmlTokens;

declare const worker: ReturnType<ReturnType<typeof _workerLoader>["load"]>;
const checkLoaderClass: (...args: Parameters<CF.WorkerStub["getDurableObjectClass"]>) => object = worker.getDurableObjectClass;
declare const workerCode: CF.WorkerLoaderWorkerCode;
const checkLoaderTails: Pick<LoaderCode, "tails"> = workerCode;
declare const workflow: WorkflowImpl;
declare const workflowInstance: WorkflowInstance;
declare const workflowStep: WorkflowStep;
const checkWorkflowDelete: Pick<CF.Workflow, "deleteBatch"> = workflow;
const checkWorkflowInstance: Pick<CF.WorkflowInstance, "id" | "status" | "pause" | "resume" | "restart" | "terminate" | "sendEvent" | "delete"> = workflowInstance;
const checkWorkflowCreate: (options?: CF.WorkflowInstanceCreateOptions) => Promise<typeof checkWorkflowInstance> = workflow.create;
const checkWorkflowBatch: (batch: CF.WorkflowInstanceCreateOptions[]) => Promise<typeof checkWorkflowInstance[]> = workflow.createBatch;
const checkWorkflowGet: (id: string) => Promise<typeof checkWorkflowInstance> = workflow.get;
const checkWorkflowSubscribe: CF.WorkflowInstance["subscribe"] = workflowInstance.subscribe;
const checkWorkflowSleep: Pick<CF.CloudflareWorkersModule.WorkflowStep, "sleep" | "sleepUntil"> = workflowStep;

declare const queue: ReturnType<typeof _queue>;
declare const batch: _QueueBatch;
declare const message: _QueueMessage;
const checkQueue: CF.Queue = queue;
const checkMessageBatch: CF.MessageBatch = batch;
const checkMessage: CF.Message = message;

declare const mail: EmailMessage;
declare const sender: ReturnType<typeof _sendEmail>;
declare const limiter: ReturnType<typeof _rateLimit>;
declare const version: ReturnType<typeof _versionMetadata>;
declare const dataset: ReturnType<typeof _analyticsDataset>;
declare const hyperdrive: ReturnType<typeof _hyperdrive>;
const checkHyperdrive: CF.Hyperdrive = hyperdrive;
declare const mtls: ReturnType<typeof _mtlsFetcher>;
const checkEmailMessage: CF.EmailMessage = mail;
const checkSendEmail: CF.SendEmail = sender;
const checkRateLimit: CF.RateLimit = limiter;
const checkVersion: CF.WorkerVersionMetadata = version;
const checkAnalytics: CF.AnalyticsEngineDataset = dataset;
const checkMtls: (input: Extract<Parameters<CF.Fetcher["fetch"]>[0], string>) => Promise<typeof checkResponse> = mtls.fetch;

declare const trace: TraceItem;
const checkTrace: CF.TraceItem = trace;

// Reports the checks as one suite: every line above is used here.
export const conformance: unknown[] = [
  checkAbortController, checkAbortSignal, checkTextDecoder, checkTextEncoder, checkURLSearchParams, checkURLPattern,
  checkURL, checkFile, checkFormData, checkBody, checkQueue, checkSql, checkSyncKv, checkTransaction, checkStorage,
  checkBlob, checkCompressionStream, checkDecompressionStream, checkFixedLengthStream, checkIdentityTransformStream,
  checkReadableStream, checkWritableStream, checkTransformStream, checkTextEncoderStream, checkTextDecoderStream,
  checkByteLengthQueuingStrategy, checkCountQueuingStrategy, checkCryptoKey, checkSubtle, checkCrypto, checkDurableObjectId,
  checkState, checkContainer, checkContext, checkObjectStub, checkR2Bucket, checkR2Checksums, checkR2Object, checkScheduler,
  checkHeaders, checkRequest, checkResponse, checkSetInterval, checkSetTimeout, checkStructuredClone, checkTrace,
  checkClearTimeout, checkClearInterval, checkReportError, checkErrorEvent, checkMessageEvent, checkEventSource, checkPerformance,
  checkHTMLTokens, checkStubConnect, checkServiceConnect, checkWebSocket, checkWebSocketPair, checkAutoResponse, checkWorkflowDelete, checkWorkflowInstance,
  checkWorkflowCreate, checkWorkflowBatch, checkWorkflowGet, checkWorkflowSleep, checkAi, checkNamespace,
  checkCursor, checkFacetGet, checkLoaderCode, checkLoaderClass, checkLoaderTails, checkWorkflowSubscribe,
  checkRpcPromise, checkRpcProperty, checkRpcHandle,
  checkEmailMessage, checkSendEmail, checkRateLimit, checkVersion, checkAnalytics, checkMtls, checkHyperdrive,
  checkDigestStream, checkWithEnv, checkQueue, checkMessageBatch, checkMessage,
];

// What does not conform yet, sorted: names with what is missing.
// Ai: run returns model-dependent data as unknown. Search, WebSockets and batch jobs are missing.
// Cache and CacheStorage: cache hits return BLADE's Response.
// CloseEvent: code is unknown and Event targets may be null.
// Container: Phase 2 omits interceptOutboundHttp(s), interceptAllOutboundHttp, exec, and full ContainerInfo typing on inspect.
// console: Bless omits timeStamp from its declarations.
// crypto: DigestStream takes a queuing strategy and lacks the toWellFormed option.
// CustomEvent: detail is unknown; Cloudflare's is generic.
// D1Database: exec takes any SQL.
// D1PreparedStatement: bind takes unknown; first/raw/all answer unknown rows; success is boolean, not true.
// DOMException: Bless omits the legacy constants from its declarations.
// DurableObject: instances lack fetch (subclasses add it); ctx is BLADE's own.
// DurableObjectNamespace: get and getByName return BLADE’s own stub.
// DurableObjectState: facets and getWebSockets return BLADE’s fetcher and sockets.
// DurableObjectStub: fetch takes string | Request; Socket uses BLADE streams; RPC methods are per-class and untyped.
// Event: target, currentTarget and srcElement may be null.
// EventSource: handlers use BLADE events. A custom fetcher is not supported.
// EventTarget: not generic over an event map; listeners are loosely typed.
// ExecutionContext: no mapVirtualHost, tracing or abort.
// fetch: Request, URL and Response have BLADE’s own types.
// Fetcher: the assets binding has fetch with BLADE's Request and Response, and no connect.
// File: the constructor requires an iterable of parts, where Cloudflare also takes undefined.
// Headers: no legacy getAll, including on the parent passed to forEach.
// HTMLRewriter: transform and the content accepted by Element, EndTag and TextChunk use BLADE's
// Response and ReadableStream. Cloudflare's Response lacks BLADE's required Symbol.toStringTag.
// KVNamespace: get answers unknown, not string | null; keys and options are loosely typed.
// MessageEvent: source and ports use BLADE's MessagePort.
// Performance: listeners use BLADE's EventTarget.
// Queue: send and sendBatch do not return metadata.
// R2Bucket: get and put lack the overloads for unconditional requests.
// R2ObjectBody: body and json have the types of BLADE’s Response.
// Request: cf is unknown and the constructor uses BLADE’s RequestInit.
// Response: an upgrade can carry a socket belonging to another VM. Data URLs have type "basic".
// RpcStub: no nominal brand or static mapping of the target's methods and getters.
// RpcTarget: lacks Cloudflare's nominal type brand.
// ScheduledController: cron/scheduledTime are unknown; no CF base fields.
// URL: Bless types the constructor arguments as strings and omits the static methods.
// WebSocket and WebSocketPair: assigning a non-callable object retains that object as the handler.
// WorkerLoader: entrypoints support fetch and RPC. No streaming tails or per-entrypoint overrides.
// Workflow: createBatch accepts the array form. Subscriptions cover status transitions only.
// WorkflowEntrypoint: no nominal RPC brand. Step results are unknown rather than generic.
// queueMicrotask: takes TimerFn; Cloudflare takes Function.
