import { initWasm, Resvg } from "@resvg/resvg-wasm";
import svg from "@resvg/resvg-wasm/index_bg.wasm";
import initYoga from "yoga-wasm-web";
import yoga from "yoga-wasm-web/dist/yoga.wasm";
import sql from "sql.js/dist/sql-wasm-browser.wasm";
import { initSync, PhotonImage, invert } from "@silvia-odwyer/photon";
import photon from "@silvia-odwyer/photon/photon_rs_bg.wasm";

const checks = {
  async resvg() {
    await initWasm(svg);
    const tree = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="8"><rect width="10" height="8" fill="red"/></svg>');
    const image = tree.render();
    const ok = image.width === 10 && image.height === 8 && image.pixels.slice(0, 4).join() === "255,0,0,255";
    image.free();
    tree.free();
    return ok;
  },
  async yoga() {
    const { Node } = await initYoga(yoga);
    const root = Node.create();
    const child = Node.create();
    root.setWidth(100);
    root.setHeight(60);
    child.setWidthPercent(50);
    root.insertChild(child, 0);
    root.calculateLayout();
    const width = child.getComputedWidth();
    root.freeRecursive();
    return width === 50;
  },
  async sql() {
    // sql.js probes self.location at import; neither BLADE nor workerd has one
    // (WorkerGlobalScope exists in both). A workerd user stubs it the same way.
    globalThis.location ??= { href: "https://wasm/sql" };
    const { default: initSqlJs } = await import("sql.js");
    const SQL = await initSqlJs({
      instantiateWasm(imports, receive) {
        const instance = new WebAssembly.Instance(sql, imports);
        receive(instance, sql);
        return instance.exports;
      },
    });
    const db = new SQL.Database();
    db.run("CREATE TABLE t(k INTEGER PRIMARY KEY, n); INSERT INTO t VALUES (1, 23), (2, 19)");
    const sum = db.exec("SELECT sum(n) FROM t")[0].values[0][0];
    db.close();
    return sum === 42;
  },
  photon() {
    initSync({ module: photon });
    const image = new PhotonImage(new Uint8Array([0, 128, 255, 255]), 1, 1);
    invert(image);
    const pixels = image.get_raw_pixels();
    image.free();
    return pixels.join() === "255,127,0,255";
  },
};

export default {
  async fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    if (!Object.hasOwn(checks, name)) return new Response("up");
    try {
      return Response.json({ [name]: (await checks[name]()) ? "ok" : "wrong answer" });
    } catch (e) {
      return Response.json({ [name]: String(e.stack ?? e) });
    }
  },
};
