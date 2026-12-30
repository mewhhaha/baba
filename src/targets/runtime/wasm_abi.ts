/** Engine type in the Wasm manifest. */
export const WASM_TARGET_KIND = "javascript-hosted-core-wasm";
/** Required core ABI version. */
export const WASM_ABI_VERSION = 14;
export const WASM_PAGE_BYTES = 65_536;
export const WASM_MAX_BYTES = 0xffff_ffff;
/** Maximum memory in 64 KiB pages. */
export const WASM_MAX_PAGES = 65_535;
/** ABI tag for UTF-16 input. */
export const WASM_SOURCE_ENCODING_UTF16 = 1;
/** ABI tag for UTF-16 offsets. */
export const WASM_SPAN_UNIT_UTF16 = 1;
/** ABI tag for caller-managed memory. */
export const WASM_HOST_OWNERSHIP_CALLER_MANAGED = 1;
/** ABI tag for results in caller buffers. */
export const WASM_RESULT_LIFETIME_CALLER_BUFFER = 1;
export const WASM_ADAPTER_HANDLE_CAPABILITY_EPOCH = 1;
export const WASM_I32_BYTES = 4;
export const WASM_UTF16_UNIT_BYTES = 2;
/** Words per lex_one result. */
export const WASM_LEX_RESULT_I32_COUNT = 2;
/** Words per lex_all record. */
export const WASM_TOKEN_RECORD_I32_COUNT = 4;
export const WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT = 5;
export const WASM_ISLAND_RESULT_I32_COUNT = 10;
export const WASM_ISLAND_RESULT_TOKEN_COUNT = 0;
export const WASM_ISLAND_RESULT_RULE_COUNT = 1;
export const WASM_ISLAND_RESULT_CHILD_COUNT = 2;
export const WASM_ISLAND_RESULT_FIELD_COUNT = 3;
export const WASM_ISLAND_RESULT_VALUE_COUNT = 4;
export const WASM_ISLAND_RESULT_ROOT_REF = 5;
export const WASM_ISLAND_RESULT_ERROR_RECORD = 6;
export const WASM_ISLAND_RESULT_ERROR_STATE = 7;
export const WASM_ISLAND_RESULT_STRUCTURAL_COUNT = 8;
export const WASM_ISLAND_RESULT_REGION_COUNT = 9;
export const WASM_ISLAND_STATUS_UNEXPECTED = 0;
export const WASM_ISLAND_STATUS_OK = 1;
export const WASM_ISLAND_STATUS_INVALID = -1;
export const WASM_ISLAND_STATUS_LEXICAL = -2;
export const WASM_ISLAND_STATUS_TRACE_LIMIT = -3;
export const WASM_ISLAND_STATUS_CAPACITY = -4;
export const WASM_ISLAND_STATUS_TRAILING = -5;
export const WASM_CURSOR_RULE_RECORD_I32_COUNT = 9;
export const WASM_CURSOR_FIELD_RECORD_I32_COUNT = 2;
export const WASM_CURSOR_VALUE_RECORD_I32_COUNT = 4;
export const WASM_CURSOR_CHILD_RECORD_I32_COUNT = 2;
export const WASM_CURSOR_VALUE_ITEM_RECORD_I32_COUNT = 2;
