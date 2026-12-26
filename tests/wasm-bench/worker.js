import kernels from "./kernels.wasm";

const functions = new WebAssembly.Instance(kernels).exports;
export default {
  fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    const value = functions[name]();
    return new Response(typeof value === "bigint" ? BigInt.asUintN(64, value).toString() : String(value >>> 0));
  },
};
