// The runtime ships no types: an Emscripten module factory.
declare module '@embedpdf/engine-runtime-wasm32' {
  const createRuntime: (options?: Record<string, unknown>) => Promise<unknown>;
  export default createRuntime;
}
