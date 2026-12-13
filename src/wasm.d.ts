// wrangler compiles imported .wasm files to WebAssembly.Module at build time.
declare module "*/wasm" {
  const module: WebAssembly.Module;
  export default module;
}
