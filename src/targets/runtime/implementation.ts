/** Identity format in generated manifests. */
export const runtimeImplementationFormat = "baba-runtime-implementation";
/** Runtime semantics version required by the loader. */
export const runtimeImplementationVersion = 6;
/** Runtime semantics identifier. */
export const runtimeImplementationSemantics = "baba-runtime-island-v6";
/** Source fingerprint computed from the private build manifest. */
export const runtimeImplementationHash = "fnv1a64:a78322157dd64033";

export const RUNTIME_IMPLEMENTATION_METADATA = {
  format: runtimeImplementationFormat,
  version: runtimeImplementationVersion,
  semantics: runtimeImplementationSemantics,
  hash: runtimeImplementationHash,
} as const;
