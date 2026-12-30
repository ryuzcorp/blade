// A socket has a stream to its peer (txSid) and one from it (rxSid), each with its
// own credits. The peer is egress for cloudflare:sockets, another VM for bindings.

interface SocketAddressInput {
  hostname?: unknown;
  port?: unknown;
}
interface SocketOptionsInput {
  secureTransport?: unknown;
  allowHalfOpen?: unknown;
  highWaterMark?: unknown;
}
interface TlsOptionsInput {
  expectedServerHostname?: unknown;
}
type WakeFn = (value?: unknown) => void;
type SocketInfoRes = (info: SocketInfoData) => void;
type ErrRej = (err: unknown) => void;

type SocketInfoData = { remoteAddress: string } | { localAddress: string };
interface TcpRxTarget {
  pieces: Uint8Array[];
  ended: boolean;
  error: string | null;
  cancelled: boolean;
  wake: WakeFn | null;
}

interface TcpState {
  binding: boolean;
  txSid: number;
  // The switch assigns this when it routes the response, independently of the call id.
  rxSid: number | null;
  allowHalfOpen: boolean;
  // Credit-based backpressure for client->egress writes.
  txCredit: number;
  txEnded: boolean;
  txCancelled: boolean;
  txWake: WakeFn | null;
  // Ordering queue for writes and `starttls` on `txSid`.
  txQueue: Promise<unknown>;
  // Active receive target (`startTls` swaps this when egress confirms the upgrade).
  rx: TcpRxTarget;
  nextRx: TcpRxTarget | null;
  opened: Promise<SocketInfoData>;
  openedRes: SocketInfoRes;
  openedRej: ErrRej;
  closed: Promise<void>;
  closedRes: () => void;
  closedRej: ErrRej;
  closedSettled: boolean;
  holdReleased: boolean;
  startTlsSocket: Socket | null;
  startTlsRes: SocketInfoRes | null;
  startTlsRej: ErrRej | null;
  remoteAddress: string;
  // `close()` promise cache.
  closePromise: Promise<void> | null;
}

const _tcpTx = new Map<number, TcpState>();
const _tcpRx = new Map<number, TcpState>();

const _tcpReleaseHold = (st: TcpState): void => {
  if (st.holdReleased) return;
  st.holdReleased = true;
  __bless_hold(false);
};

const _tcpSettleClose = (st: TcpState, err?: Error): void => {
  if (st.startTlsRej !== null) {
    const rej = st.startTlsRej;
    st.startTlsRes = null;
    st.startTlsRej = null;
    rej(err ?? new Error("TLS connection closed"));
  }
  if (!st.closedSettled) {
    st.closedSettled = true;
    if (err !== undefined) st.closedRej(err);
    else st.closedRes();
  }
  _tcpTx.delete(st.txSid);
  if (st.rxSid !== null) _tcpRx.delete(st.rxSid);
  st.txWake?.();
  st.txWake = null;
  _tcpReleaseHold(st);
};

const _tcpCleanupRx = (rx: TcpRxTarget, err?: Error): void => {
  rx.ended = true;
  if (err !== undefined) rx.error = err.message;
  rx.wake?.();
};

const _tcpHandleCredit = (sid: number, bytes: number): boolean => {
  const st = _tcpTx.get(sid);
  if (!st) return false;
  st.txCredit += bytes;
  const w = st.txWake;
  st.txWake = null;
  w?.();
  return true;
};

const _tcpHandleCancel = (sid: number): boolean => {
  const st = _tcpTx.get(sid);
  if (!st) return false;
  st.txCancelled = true;
  if (st.binding && (st.rx.ended || st.rx.cancelled)) _tcpSettleClose(st);
  const w = st.txWake;
  st.txWake = null;
  w?.();
  return true;
};

const _tcpHandleData = (sid: number, payload: string): boolean => {
  const st = _tcpRx.get(sid);
  if (!st) return false;
  const rx = st.rx;
  if (rx.cancelled || rx.ended) return true;
  rx.pieces.push(Uint8Array.fromBase64(payload));
  const w = rx.wake;
  rx.wake = null;
  w?.();
  return true;
};

const _tcpHandleStartTls = (sid: number): void => {
  const st = _tcpRx.get(sid);
  if (!st || st.nextRx === null) return;
  const oldRx = st.rx;
  const newRx = st.nextRx;
  st.nextRx = null;
  st.rx = newRx;
  if (st.startTlsSocket !== null) st.startTlsSocket._upgraded = true;
  if (st.startTlsRes !== null) {
    const res = st.startTlsRes;
    st.startTlsRes = null;
    st.startTlsRej = null;
    res({ remoteAddress: st.remoteAddress });
  }
  _tcpCleanupRx(oldRx);
};

const _tcpHandleEnd = (sid: number, error: string | null): boolean => {
  const st = _tcpRx.get(sid);
  if (!st) return false;
  const err = error !== null ? new Error(error) : undefined;
  _tcpCleanupRx(st.rx, err);
  if (st.nextRx !== null) {
    _tcpCleanupRx(st.nextRx, err);
    st.nextRx = null;
  }
  if (st.binding) {
    if (!err && st.allowHalfOpen && !st.txEnded && !st.txCancelled) return true;
    _tcpEndTx(st);
  }
  _tcpSettleClose(st, err);
  return true;
};

const _tcpWaitCredit = (st: TcpState, need: number): Promise<void> => {
  if (st.txCredit >= need || st.txCancelled || st.txEnded || st.closedSettled) return Promise.resolve();
  return new Promise<void>((resolve) => { st.txWake = () => resolve(); });
};

const _tcpSendBytes = async (st: TcpState, data: Uint8Array): Promise<void> => {
  if (st.txCancelled || st.txEnded || st.closedSettled) {
    throw new Error("The socket is closed");
  }
  for (let at = 0; at < data.length;) {
    const n = Math.min(_PIECE, data.length - at);
    while (st.txCredit < n) {
      if (st.txCancelled || st.txEnded || st.closedSettled || (st.binding && st.closePromise)) {
        throw new Error("The socket is closed");
      }
      await _tcpWaitCredit(st, n);
    }
    if (st.txCancelled || st.txEnded || st.closedSettled) {
      throw new Error("The socket is closed");
    }
    _send({ t: "data", sid: st.txSid }, data.subarray(at, at + n));
    st.txCredit -= n;
    at += n;
  }
};

const _tcpEndTx = (st: TcpState, error?: string): void => {
  if (st.txEnded || st.txCancelled) return;
  st.txEnded = true;
  _send({ t: "end", sid: st.txSid, error });
  const w = st.txWake;
  st.txWake = null;
  w?.();
};

const _tcpMakeReadable = (st: TcpState, rx: TcpRxTarget): ReadableStream =>
  new ReadableStream({
    type: "bytes",
    async pull(controller) {
      for (;;) {
        if (rx.pieces.length > 0) {
          const piece = rx.pieces.shift() as Uint8Array<ArrayBuffer>, bytes = piece.length;
          controller.enqueue(piece);
          if (!rx.ended && !rx.cancelled && !st.closedSettled) _send({ t: "credit", sid: st.rxSid, bytes });
          return;
        }
        if (rx.ended) {
          if (rx.error !== null) controller.error(new Error(rx.error));
          else _closeBytes(controller);
          return;
        }
        await new Promise((resolve) => { rx.wake = resolve; });
      }
    },
    cancel() {
      if (rx.cancelled) return;
      rx.cancelled = true;
      rx.pieces = [];
      if (st.rx === rx && !st.closedSettled) {
        if (st.rxSid !== null) _send({ t: "cancel", sid: st.rxSid });
        if (!st.allowHalfOpen) {
          _tcpEndTx(st);
          _tcpSettleClose(st);
        } else if (st.txEnded || (st.binding && st.txCancelled)) {
          _tcpSettleClose(st);
        }
      }
    },
  }, { highWaterMark: 0 });

const _tcpMakeWritable = (st: TcpState, owner: Socket): WritableStream =>
  new WritableStream({
    write(chunk) {
      if (owner._transferred) return Promise.reject(new TypeError("Socket has been upgraded with startTls"));
      let bytes: Uint8Array;
      if (chunk instanceof Uint8Array) bytes = chunk;
      else if (chunk instanceof ArrayBuffer || ArrayBuffer.isView(chunk)) bytes = _view(chunk);
      else return Promise.reject(new TypeError("Socket writable stream expects bytes"));
      if (bytes.length === 0) return Promise.resolve();
      const copy = bytes.slice();
      const next = st.txQueue.then(() => _tcpSendBytes(st, copy));
      st.txQueue = next.catch(() => {});
      return next;
    },
    close() {
      if (owner._transferred) return Promise.resolve();
      const next = st.txQueue.then(() => {
        _tcpEndTx(st);
        if (st.rx.ended || st.rx.cancelled) _tcpSettleClose(st);
      });
      st.txQueue = next.catch(() => {});
      return next;
    },
    abort() {
      if (owner._transferred) return Promise.resolve();
      _tcpEndTx(st, "aborted");
      if (st.rxSid !== null && !st.rx.ended && !st.rx.cancelled) _send({ t: "cancel", sid: st.rxSid });
      _tcpCleanupRx(st.rx, new Error("aborted"));
      _tcpSettleClose(st);
      return Promise.resolve();
    },
  });

const _unsigned = (value: unknown): number => {
  if (typeof value === "bigint") throw new TypeError("Cannot convert a BigInt value to a number");
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError("The value cannot be converted because it is not an integer.");
  if (n < 0) throw new TypeError("The value cannot be converted because it is negative and this API expects a positive number.");
  return Math.trunc(n);
};

// A binding accepts a SocketAddress dictionary or the authority of a URL.
const _bindingAddress = (address: unknown): { hostname: string; port: number } => {
  if (address == null) throw new TypeError("Cannot initialize SocketAddress with required members from an undefined or null value.");
  const invalid = "Specified address is empty string, contains unsupported characters or is too long.";
  if (typeof address === "object" || typeof address === "function") {
    const obj = address as SocketAddressInput;
    const hostname = `${obj.hostname}`;
    const port = _unsigned(obj.port);
    if (port > 65535) throw new TypeError("Value out of range. Must be less than or equal to 65535.");
    if (hostname.length > 255 || /[^!-~]/.test(hostname)) throw new TypeError(invalid);
    return { hostname, port };
  }
  const text = `${address}`;
  if (!text.trim()) throw new TypeError("Specified address is missing hostname.");
  const authority = text.split(/[/?#]/, 1)[0].trimEnd().replace(/[\t\n\r]/g, "");
  const parsed = /^(\[[0-9a-fA-F:.]+\]|[^\s:\\]+)(?::(\d*))?$/.exec(authority);
  if (!parsed || Number(parsed[2]) > 65535) throw new TypeError("Specified address could not be parsed.");
  if (!parsed[2]) throw new TypeError("Specified address is missing port.");
  if (text.length > 255 || /[^!-~]/.test(text)) throw new TypeError(invalid);
  return { hostname: parsed[1].replace(/^\[|\]$/g, ""), port: Number(parsed[2]) };
};
const _bindingOptions = (options?: SocketOptionsInput): SocketOptionsInput => {
  if (options === null) throw new TypeError("Cannot initialize SocketOptions with required members from an undefined or null value.");
  const { secureTransport, allowHalfOpen, highWaterMark } = _checkDict(options, "connect", "Fetcher", 2, "SocketOptions");
  if (typeof highWaterMark === "bigint") {
    if (highWaterMark < 0n || highWaterMark >= 2n ** 64n) {
      throw new TypeError("The value cannot be converted because it is either negative and this API expects a positive bigint, or the value would be truncated.");
    }
  } else if (highWaterMark !== undefined) {
    const n = Number(highWaterMark);
    if (!Number.isFinite(n)) throw new TypeError("The value cannot be converted because it is not an integer.");
    if (n < 0) throw new TypeError("The value cannot be converted because it is negative and this API expects a positive bigint.");
    if (n >= 2 ** 64) throw new TypeError("Value out of range. Must be less than or equal to 18446744073709551615.");
  }
  return { secureTransport, allowHalfOpen, highWaterMark };
};

const _parseTcpPort = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n)) throw new TypeError("The value cannot be converted because it is not an integer.");
  if (n < 0) throw new TypeError("The value cannot be converted because it is negative and this API expects a positive number.");
  if (n > 65535) throw new TypeError("Value out of range. Must be less than or equal to 65535.");
  if (n === 0) throw new TypeError("Specified address is missing port.");
  return n;
};

const _parseTcpAddress = (address: unknown): { hostname: string; port: number } => {
  if (typeof address === "string") {
    if (address.length === 0) throw new TypeError("Specified address is missing hostname.");
    let hostname: string;
    let portStr: string;
    if (address.startsWith("[")) {
      const close = address.indexOf("]");
      if (close < 0) throw new TypeError("Specified address is missing hostname.");
      if (close + 1 >= address.length || address[close + 1] !== ":") throw new TypeError("Specified address is missing port.");
      hostname = address.slice(1, close);
      portStr = address.slice(close + 2);
    } else {
      const colon = address.lastIndexOf(":");
      if (colon < 0) throw new TypeError("Specified address is missing port.");
      hostname = address.slice(0, colon);
      portStr = address.slice(colon + 1);
    }
    if (hostname.length === 0) throw new TypeError("Specified address is missing hostname.");
    if (portStr.length === 0) throw new TypeError("Specified address is missing port.");
    if (!/^\d+$/.test(portStr)) throw new TypeError("Specified address is missing port.");
    return { hostname, port: _parseTcpPort(Number(portStr)) };
  }
  if (address !== null && typeof address === "object") {
    const obj = address as SocketAddressInput;
    const hostname = typeof obj.hostname === "string" ? obj.hostname : "";
    if (hostname.length === 0) throw new TypeError("Specified address is missing hostname.");
    if (obj.port === undefined || obj.port === null) throw new TypeError("Specified address is missing port.");
    return { hostname, port: _parseTcpPort(obj.port) };
  }
  throw new TypeError("Specified address is missing hostname.");
};

const _newRxTarget = (): TcpRxTarget => ({
  pieces: [], ended: false, error: null, cancelled: false, wake: null,
});

class Socket {
  declare _state: TcpState;
  declare _secureTransport: "off" | "on" | "starttls";
  declare _readable: ReadableStream;
  declare _writable: WritableStream;
  declare _upgraded: boolean;
  declare _transferred: boolean;
  declare _startTlsCalled: boolean;
  declare _opened: Promise<SocketInfoData>;
  declare _closed: Promise<void>;

  constructor(st: TcpState, secureTransport: "off" | "on" | "starttls", rx: TcpRxTarget) {
    this._state = st;
    this._secureTransport = secureTransport;
    this._upgraded = false;
    this._transferred = false;
    this._startTlsCalled = false;
    this._opened = st.opened;
    this._closed = st.closed;
    this._readable = _tcpMakeReadable(st, rx);
    this._writable = _tcpMakeWritable(st, this);
  }
  get readable(): ReadableStream { return this._readable; }
  get writable(): WritableStream { return this._writable; }
  get opened(): Promise<SocketInfoData> { return this._opened; }
  get closed(): Promise<void> { return this._closed; }
  get upgraded(): boolean { return this._upgraded; }
  get secureTransport(): "off" | "on" | "starttls" { return this._secureTransport; }
  get protocol(): "tcp" { return "tcp"; }
  close(): Promise<void> {
    const st = this._state;
    if (st.closePromise !== null) return st.closePromise;
    st.closePromise = (async () => {
      // Closing must also release a writer blocked on an unread binding stream.
      if (st.binding && st.txWake) _tcpEndTx(st);
      await st.txQueue;
      _tcpEndTx(st);
      if (!st.rx.cancelled && !st.rx.ended) {
        st.rx.cancelled = true;
        st.rx.pieces = [];
        if (st.rxSid !== null) _send({ t: "cancel", sid: st.rxSid });
        _tcpCleanupRx(st.rx);
      }
      if (st.nextRx !== null) {
        _tcpCleanupRx(st.nextRx);
        st.nextRx = null;
      }
      _tcpSettleClose(st);
    })();
    return st.closePromise;
  }
  startTls(options?: TlsOptionsInput): Socket {
    if (this._secureTransport === "on") throw new TypeError("Cannot startTls on a TLS socket.");
    if (this._secureTransport !== "starttls") throw new TypeError("The `secureTransport` socket option must be set to 'starttls' for startTls to be used.");
    if (this._startTlsCalled) throw new TypeError("startTls has already been called on this socket, or the socket was transferred over RPC.");
    this._startTlsCalled = true;
    this._transferred = true;
    const serverName = typeof options?.expectedServerHostname === "string" ? options.expectedServerHostname : "";
    const st = this._state;
    const newRx = _newRxTarget();
    st.nextRx = newRx;
    const tlsOpenedD = Promise.withResolvers<SocketInfoData>();
    tlsOpenedD.promise.then(undefined, () => {});
    st.startTlsRes = tlsOpenedD.resolve;
    st.startTlsRej = tlsOpenedD.reject;
    const upgraded = new Socket(st, "on", newRx);
    upgraded._opened = tlsOpenedD.promise;
    if (st.binding) {
      const error = new Error("startTls() is not supported on this connection.");
      _tcpCleanupRx(newRx, error);
      tlsOpenedD.reject(error);
      upgraded._closed = Promise.reject(error);
      upgraded._closed.catch(() => {});
      void this.close();
      return upgraded;
    }
    st.startTlsSocket = upgraded;
    st.txQueue = st.txQueue.then(() => {
      if (!st.txCancelled && !st.txEnded && !st.closedSettled) {
        _send({ t: "starttls", sid: st.txSid, serverName });
      }
    }).catch(() => {});
    return upgraded;
  }
}

const _tcpState = (binding: boolean, remoteAddress: string, allowHalfOpen: boolean): TcpState => {
  __bless_hold(true);
  const openedD = Promise.withResolvers<SocketInfoData>();
  const closedD = Promise.withResolvers<void>();
  openedD.promise.then(undefined, () => {});
  closedD.promise.then(undefined, () => {});
  const txSid = ++_lastId;
  const rx = _newRxTarget();
  const st: TcpState = {
    binding, txSid, rxSid: null, allowHalfOpen,
    txCredit: _CREDIT, txEnded: false, txCancelled: false, txWake: null,
    txQueue: Promise.resolve(),
    rx, nextRx: null,
    opened: openedD.promise, openedRes: openedD.resolve, openedRej: openedD.reject,
    closed: closedD.promise, closedRes: closedD.resolve, closedRej: closedD.reject,
    closedSettled: false, holdReleased: false, startTlsSocket: null,
    startTlsRes: null, startTlsRej: null, remoteAddress, closePromise: null,
  };
  _tcpTx.set(txSid, st);
  return st;
};

interface SocketBinding {
  to: string | ObjectAddress;
  service?: ServiceOptions;
}

const _socketAddress = (hostname: string, port: number): string =>
  (hostname.includes(":") && !hostname.startsWith("[") ? "[" + hostname + "]" : hostname) + ":" + port;

const _databaseRoute = (host: string, port: number) => {
  for (const addresses of [_event()?.hyperdrive, _startupDatabases]) {
    if (!addresses) continue;
    for (const db of addresses.values()) {
      if ((db.host === host || db.ip === host) && db.port === port) return { hyperdrive: db.id, token: db.password };
    }
  }
  return undefined;
};

const _dial = (address: string | SocketAddressInput, options?: SocketOptionsInput, binding?: SocketBinding, certificateId?: string): Socket => {
  const { hostname, port } = binding ? _bindingAddress(address) : _parseTcpAddress(address);
  if (binding) options = _bindingOptions(options);
  const secure = options?.secureTransport ?? "off";
  if (secure !== "off" && secure !== "on" && secure !== "starttls") {
    throw new TypeError("Unsupported value in secureTransport socket option: " + String(secure));
  }
  if (binding && secure === "on") throw new Error("Incoming CONNECT with TLS not supported");
  if (certificateId !== undefined && secure === "off") throw new TypeError("mTLS requires secureTransport on or starttls");
  const allowHalfOpen = Boolean(options?.allowHalfOpen);
  const st = _tcpState(binding !== undefined, _socketAddress(hostname, port), allowHalfOpen);
  const sock = new Socket(st, secure, st.rx);
  const sent = _call((id) => {
    const target = binding ? { to: binding.to, kind: "connect", ...binding.service } : { to: "net", kind: "tcp", ..._databaseRoute(hostname, port) };
    const head: FrameHead = { t: "req", id, ...target, host: hostname, port, secure, allowHalfOpen, body: st.txSid };
    if (certificateId !== undefined) head.certificateId = certificateId;
    _send(head);
  });
  sent.then(({ head }) => {
    const sid = head.body;
    if (typeof sid === "number") {
      st.rxSid = sid;
      if (st.closedSettled || st.rx.cancelled) _send({ t: "cancel", sid });
      else _tcpRx.set(sid, st);
    }
    const remote = typeof head.remoteAddress === "string" ? head.remoteAddress : st.remoteAddress;
    st.remoteAddress = remote;
    st.openedRes({ remoteAddress: remote });
  }, (err) => {
    st.openedRej(err);
    _tcpCleanupRx(st.rx, err instanceof Error ? err : new Error(String(err)));
    if (st.nextRx !== null) {
      _tcpCleanupRx(st.nextRx, err instanceof Error ? err : new Error(String(err)));
      st.nextRx = null;
    }
    _tcpSettleClose(st, err instanceof Error ? err : new Error(String(err)));
  });
  return sock;
};

// Keep the public function separate so extra arguments cannot select a binding.
const _connect = (address: string | SocketAddressInput, options?: SocketOptionsInput): Socket => {
  if (_outbound !== undefined) throw _outboundDenied();
  return _dial(address, options);
};
const _CONNECT_REFUSED = "proxy request failed, cannot connect to the specified address";

// Register the request stream before awaiting the object's input gate. Data can arrive
// immediately, even when the caller has not yet awaited socket.opened.
const _incomingSocket = (head: FrameHead): Socket => {
  if (typeof head.body !== "number" || typeof head.host !== "string" || typeof head.port !== "number") {
    throw new Error(_CONNECT_REFUSED);
  }
  const localAddress = _socketAddress(head.host, head.port);
  const st = _tcpState(true, "", true);
  st.rxSid = head.body;
  _tcpRx.set(head.body, st);
  st.openedRes({ localAddress });
  return new Socket(st, "off", st.rx);
};

const _serveSocket = async (head: FrameHead, socket: Socket, run: (socket: Socket) => unknown): Promise<void> => {
  const st = socket._state;
  _send({ t: "res", id: head.id, body: st.txSid });
  try {
    await run(socket);
  } catch (e) {
    // The open response has gone out. Report a handler failure on the stream.
    _tcpEndTx(st, _failure(e).message);
  } finally {
    await socket.close();
  }
};

const _SOCKETS_MODULE = { connect: _connect };
