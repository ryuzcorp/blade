// Static files of this Worker. The binding uses the same lookup as an incoming request,
// but never falls through to the Worker that called it.
interface AssetOptions {
  binding?: string;
  html_handling?: "auto-trailing-slash" | "force-trailing-slash" | "drop-trailing-slash" | "none";
  not_found_handling?: "none" | "404-page" | "single-page-application";
  run_worker_first?: boolean | string[];
}
type AssetChanges = [name: string, value: string | null][];
interface AssetRules {
  headers: [pattern: string, changes: AssetChanges][];
  redirects: [pattern: string, target: string, status: number][];
}

interface AssetPattern {
  host: boolean;
  names: string[];
  regex: RegExp;
}
interface AssetRedirect { target: string; status: number; order: number }
interface AssetConfig extends AssetOptions {
  headers: { pattern: AssetPattern; changes: AssetChanges }[];
  exact: Map<string, AssetRedirect>;
  dynamic: { pattern: AssetPattern; rule: AssetRedirect }[];
}

// Escape literal text before inserting captures. Match the encoded pathname so a
// captured %2F cannot turn into a slash or a header value into a line break.
const _assetPattern = (source: string): AssetPattern => {
  const names: string[] = [];
  const host = source.startsWith("https://");
  const path = host ? source.indexOf("/", 8) : 0;
  const pattern = source.replace(/:[A-Za-z]\w*|\*|[.+?^$\x7b\x7d()|[\]\\]/g, (token, at) => {
    if (token === "*") {
      names.push("splat");
      return "(.*)";
    }
    if (token.startsWith(":")) {
      names.push(token.slice(1));
      return host && (path === -1 || at < path) ? "([^./]+)" : "([^/]+)";
    }
    return "\\" + token;
  });
  return { host, names, regex: new RegExp("^" + pattern + (path === -1 ? "/" : "") + "$") };
};

const _configureAssets = (options: AssetOptions, rules: AssetRules): AssetConfig => {
  const headers = rules.headers.map(([source, changes]) => ({ pattern: _assetPattern(source), changes }));
  const exact = new Map<string, AssetRedirect>();
  const dynamic: AssetConfig["dynamic"] = [];
  rules.redirects.forEach(([source, target, status], order) => {
    const rule = { target, status, order };
    if (/\*|:[A-Za-z]/.test(source)) dynamic.push({ pattern: _assetPattern(source), rule });
    else if (!exact.has(source)) exact.set(source, rule);
  });
  return { ...options, headers, exact, dynamic };
};

const _assetCaptures = (pattern: AssetPattern, url: URL): RegExpExecArray | null =>
  pattern.regex.exec(pattern.host ? "https://" + url.hostname + url.pathname : url.pathname);

const _assetSubstitute = (text: string, pattern: AssetPattern, matched: RegExpExecArray): string =>
  text.replace(/:([A-Za-z]\w*)/g, (token, name) => {
    const index = pattern.names.indexOf(name);
    return index === -1 ? token : matched[index + 1];
  });

const _assetHeaders = (config: AssetConfig, headers: Headers, request: URL, target: URL): void => {
  const assigned = new Set<string>();
  for (const { pattern, changes } of config.headers) {
    const matched = _assetCaptures(pattern, request) ?? (target !== request && _assetCaptures(pattern, target));
    if (!matched) continue;
    for (const [key, value] of changes) {
      const name = key.toLowerCase();
      if (value === null) {
        headers.delete(name);
        assigned.delete(name);
      } else {
        const expanded = _assetSubstitute(value, pattern, matched);
        if (assigned.has(name)) headers.append(name, expanded);
        else headers.set(name, expanded);
        assigned.add(name);
      }
    }
  }
};

// Look up literal paths once, checking only dynamic rules that precede that entry.
const _assetRedirect = (config: AssetConfig, url: URL): Response | URL => {
  let redirect = config.exact.get(url.pathname);
  for (const { pattern, rule } of config.dynamic) {
    if (redirect && rule.order > redirect.order) break;
    const matched = _assetCaptures(pattern, url);
    if (matched) {
      redirect = { ...rule, target: _assetSubstitute(rule.target, pattern, matched) };
      break;
    }
  }
  if (!redirect) return url;
  const { target, status } = redirect;
  // A splat can supply a second leading slash, even after normalizing dot segments.
  const local = target.startsWith("/");
  if (target.startsWith("//") || target.includes("\\")) return new Response(null, { status: 404 });
  let dest: URL;
  try { dest = new URL(target, url.href); }
  catch { return new Response(null, { status: 404 }); }
  if (local ? dest.origin !== url.origin || dest.pathname.startsWith("//") :
      (dest.protocol !== "http:" && dest.protocol !== "https:") || dest.username || dest.password) {
    return new Response(null, { status: 404 });
  }
  // One lookup only. A rewrite never restarts redirect processing.
  if (status === 200) return dest;
  if (!dest.search) dest.search = url.search;
  else {
    const fixed = new Set(dest.searchParams.keys());
    for (const [key, value] of url.searchParams) if (!fixed.has(key)) dest.searchParams.append(key, value);
  }
  const location = local ? dest.pathname + dest.search + dest.hash : dest.href;
  return new Response(null, { status, headers: { location } });
};

let _assets: AssetConfig | undefined;

const _assetTypes: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", map: "application/json", txt: "text/plain", csv: "text/csv", xml: "application/xml",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
  ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm", pdf: "application/pdf", mp4: "video/mp4",
  webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", webmanifest: "application/manifest+json",
};
const _assetType = (path: string): string => {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const type = Object.hasOwn(_assetTypes, ext) ? _assetTypes[ext] : "application/octet-stream";
  return type.startsWith("text/") ? type + "; charset=utf-8" : type;
};

// A star matches any run, including slashes. The other characters are literal.
const _assetGlob = (pattern: string, path: string): boolean => {
  const parts = pattern.split("*");
  if (parts.length === 1) return path === pattern;
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length - 1; i++) {
    const pos = path.indexOf(parts[i], at);
    if (pos < 0) return false;
    at = pos + parts[i].length;
  }
  const last = parts[parts.length - 1];
  return at + last.length <= path.length && path.endsWith(last);
};

const _routeAsset = (config: AssetConfig, request: Request, worker: boolean): Response | null => {
  const first = config.run_worker_first;
  if (first === true || (worker && request.method !== "GET" && request.method !== "HEAD")) return null;
  if (worker && request.headers.get("upgrade")?.toLowerCase() === "websocket") return null;
  const url = new URL(request.url);
  if (Array.isArray(first)) {
    // An exclusion wins even over a more specific inclusion.
    const excluded = first.some(rule => rule.startsWith("!") && _assetGlob(rule.slice(1), url.pathname));
    if (!excluded && first.some(rule => _assetGlob(rule, url.pathname))) return null;
  }
  const navigation = request.headers.get("sec-fetch-mode") === "navigate" &&
    (_flags.has("assets_navigation_prefers_asset_serving") || (_compatDate >= "2025-04-01" && !_flags.has("assets_navigation_has_no_effect")));
  const answer = _serveAsset(config, request, url, !worker || Array.isArray(first) || navigation);
  return answer ?? (worker ? null : new Response(null, { status: 404 }));
};

const _assetBinding = (config: AssetConfig) => ({
  async fetch(input: string | Request | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request && init === undefined ? input : new Request(input instanceof URL ? input.href : input, init);
    request.signal.throwIfAborted();
    _chargeSubrequest();
    const response = _serveAsset(config, request, new URL(request.url), true) ?? new Response(null, { status: 404 });
    _resStateOf(response).url = request.url;
    _freezeHeaders(response.headers);
    return response;
  },
});

interface AssetMatch {
  file: AssetFile;
  path: string;
  canonical: string;
}

const _assetMatch = (path: string, canonical = path): AssetMatch | null => {
  const file = __blade_asset(path);
  return file && !file.is_dir ? { file, path, canonical } : null;
};

// A file and the index of a directory may have the same short name. In auto mode
// the slash distinguishes them. When both would have one URL the other keeps its full name.
const _findAsset = (path: string, mode: AssetConfig["html_handling"]): AssetMatch | null => {
  const exact = _assetMatch(path);
  if (mode === "none" || (exact && !path.endsWith(".html"))) return exact;
  const base = path.replace(/\/index(?:\.html)?$|\.html$|\/$/, "");
  const slash = base + "/";
  const short = base || "/";
  const flat = base ? _assetMatch(base + ".html", mode === "force-trailing-slash" ? slash : short) : null;
  const index = _assetMatch(slash + "index.html", mode === "drop-trailing-slash" ? short : slash);
  if (flat && index) {
    if (mode === "force-trailing-slash") return path === flat.path ? exact : index;
    if (mode === "drop-trailing-slash") return path === index.path ? exact : flat;
  }
  const match = path.endsWith("/") || path.endsWith("/index") || path.endsWith("/index.html") ? index ?? flat : flat ?? index;
  // Do not redirect to an unrelated file at the short name.
  if (match && match.canonical === short && base && _assetMatch(base)) return exact;
  return match ?? exact;
};

const _serveAsset = (config: AssetConfig, request: Request, original: URL, fallback: boolean): Response | null => {
  const url = _assetRedirect(config, original);
  if (url instanceof Response) return url;
  let path: string;
  try { path = decodeURIComponent(url.pathname).replace(/\/+/g, "/"); }
  catch { return null; }
  if (!path.startsWith("/") || path.length > 4096 || path.includes("\0") || path.includes("\\") || path.split("/").some(part => part === ".." || part === ".")) return null;
  let match = _findAsset(path, config.html_handling);
  let status = 200;
  if (!match && fallback) {
    if (config.not_found_handling === "single-page-application") match = _assetMatch("/index.html", path);
    if (config.not_found_handling === "404-page") {
      status = 404;
      let dir = path;
      while (!match && dir) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        match = _assetMatch(dir + "/404.html", path);
      }
    }
  }
  if (!match) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const canonical = match.canonical.split("/").map(encodeURIComponent).join("/");
  if (url === original && canonical !== url.pathname) return new Response(null, { status: 307, headers: { location: canonical + url.search } });
  const response = _assetResponse(request, match, status);
  _assetHeaders(config, response.headers, original, url);
  return response;
};

const _assetResponse = (request: Request, { file, path }: AssetMatch, status: number): Response => {
  const etag = '"' + file.tag + '"';
  const headers = new Headers({
    etag, "cache-control": "public, max-age=0, must-revalidate", "accept-ranges": "bytes", "content-type": _assetType(path),
  });
  const tags = request.headers.get("if-none-match")?.split(",").map(tag => tag.trim());
  if (status === 200 && tags?.some(tag => tag === "*" || tag === etag || tag === "W/" + etag)) {
    return new Response(null, { status: 304, headers });
  }
  let offset = 0, end = file.size;
  const condition = request.headers.get("if-range");
  if (status === 200 && (condition === null || condition === etag)) {
    const range = _byteRange(request.headers.get("range") ?? "", file.size);
    if (range === "unsatisfiable") {
      headers.set("content-range", "bytes */" + file.size);
      headers.set("content-length", "0");
      return new Response(null, { status: 416, headers });
    }
    if (range) {
      status = 206;
      offset = range[0];
      end = range[1] + 1;
      headers.set("content-range", "bytes " + offset + "-" + range[1] + "/" + file.size);
    }
  }
  const length = end - offset;
  headers.set("content-length", String(length));
  const body = request.method === "HEAD" ? null : new ReadableStream({
    type: "bytes",
    pull(controller) {
      if (offset === end) return _closeBytes(controller);
      const n = Math.min(end - offset, _PIECE);
      const data = __blade_asset(path, offset, n, file.tag);
      if (data === null) throw new Error("The asset changed while it was being read");
      offset += n;
      controller.enqueue(Uint8Array.fromBase64(data));
    },
  }, { highWaterMark: 0 });
  const response = new Response(body, { status, headers });
  _resStateOf(response).length = length;
  return response;
};
