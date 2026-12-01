#![no_std]

use core::arch::wasm32::{
    i16x8_bitmask, i32x4_splat, i8x16_swizzle, u16x8_eq, u16x8_min, u16x8_shr, u16x8_splat, u8x16,
    v128, v128_and, v128_load, v128_store,
};
use core::panic::PanicInfo;

const WASM_ABI_VERSION: i32 = 14;
const RUNTIME_IMPLEMENTATION_VERSION: i32 = 6;
const MAX_WASM_PAGES: i32 = 65_535;
const SOURCE_ENCODING_UTF16: i32 = 1;
const SPAN_UNIT_UTF16: i32 = 1;
const HOST_OWNERSHIP_CALLER_MANAGED: i32 = 1;
const RESULT_LIFETIME_CALLER_BUFFER: i32 = 1;

const PLAN_MAGIC: i32 = 0x3150_5742;
const PLAN_FORMAT_VERSION: i32 = 9;
const PLAN_HEADER_MAGIC: i32 = 0;
const PLAN_HEADER_FORMAT_VERSION: i32 = 1;
const PLAN_HEADER_PARSER_PLAN_VERSION: i32 = 2;
const PLAN_HEADER_DFA_STATE_COUNT: i32 = 3;
const PLAN_HEADER_ISLAND_STATE_COUNT: i32 = 4;
const PLAN_HEADER_FAST_SPECS: i32 = 5;
const PLAN_HEADER_ASCII_TRANSITIONS: i32 = 6;
const PLAN_HEADER_TRANSITION_ROWS: i32 = 7;
const PLAN_HEADER_TRANSITIONS: i32 = 8;
const PLAN_HEADER_ISLAND_PLAN: i32 = 9;
const PLAN_HEADER_BYTE_LENGTH: i32 = 13;
const PLAN_HEADER_SPEC_COUNT: i32 = 14;
const PLAN_HEADER_ACCEPT_CANDIDATE_ROWS: i32 = 17;
const PLAN_HEADER_ACCEPT_CANDIDATES: i32 = 18;
const PLAN_HEADER_SPEC_FLAGS: i32 = 21;
const PLAN_HEADER_SPEC_FOLLOW_STARTS: i32 = 22;
const PLAN_HEADER_SPEC_NOT_FOLLOW_STARTS: i32 = 23;
const PLAN_HEADER_GUARD_STATE_COUNT: i32 = 24;
const PLAN_HEADER_GUARD_ACCEPTS: i32 = 25;
const PLAN_HEADER_GUARD_TRANSITION_ROWS: i32 = 26;
const PLAN_HEADER_GUARD_TRANSITIONS: i32 = 27;
const PLAN_HEADER_SPEC_WORD_ROWS: i32 = 28;
const PLAN_HEADER_WORD_ROWS: i32 = 29;
const PLAN_HEADER_WORD_CODE_POINTS: i32 = 30;
const PLAN_HEADER_DFA_START_STATE: i32 = 31;
const PLAN_HEADER_BYTES: i32 = 36 * 4;
const SPEC_FLAG_FOLLOW_EOF: i32 = 2;
const SPEC_FLAG_HAS_FOLLOW: i32 = 4;
const COMPACT_I16_OFFSET_TAG: i32 = 2;
const COMPACT_U16_OFFSET_BASE: i32 = 0x4000_0000;

const LEX_RESULT_I32_COUNT: i32 = 2;
const TOKEN_RECORD_I32_COUNT: i32 = 4;
const INCREMENTAL_TOKEN_RECORD_I32_COUNT: i32 = 5;
const ISLAND_RESULT_I32_COUNT: i32 = 10;
const ISLAND_RESULT_TOKEN_COUNT: i32 = 0;
const ISLAND_RESULT_RULE_COUNT: i32 = 1;
const ISLAND_RESULT_CHILD_COUNT: i32 = 2;
const ISLAND_RESULT_FIELD_COUNT: i32 = 3;
const ISLAND_RESULT_VALUE_COUNT: i32 = 4;
const ISLAND_RESULT_ROOT_REF: i32 = 5;
const ISLAND_RESULT_ERROR_RECORD: i32 = 6;
const ISLAND_RESULT_ERROR_STATE: i32 = 7;
const ISLAND_RESULT_STRUCTURAL_COUNT: i32 = 8;
const ISLAND_RESULT_REGION_COUNT: i32 = 9;
const CURSOR_RULE_RECORD_I32_COUNT: i32 = 9;
const CURSOR_CHILD_RECORD_I32_COUNT: i32 = 2;
const CURSOR_FIELD_RECORD_I32_COUNT: i32 = 2;
const CURSOR_VALUE_RECORD_I32_COUNT: i32 = 4;
const CURSOR_VALUE_REF: i32 = 1;
const ISLAND_STATUS_UNEXPECTED: i32 = 0;
const ISLAND_STATUS_OK: i32 = 1;
const ISLAND_STATUS_INVALID: i32 = -1;
const ISLAND_STATUS_LEXICAL: i32 = -2;
const ISLAND_STATUS_TRACE_LIMIT: i32 = -3;
const ISLAND_STATUS_CAPACITY: i32 = -4;
const ISLAND_STATUS_TRAILING: i32 = -5;
const ISLAND_CONFIG_I32_COUNT: i32 = 8;
const ISLAND_CONFIG_TERMINAL_COUNT: i32 = 0;
const ISLAND_CONFIG_START_STATE: i32 = 1;
const ISLAND_CONFIG_ACCEPTING_MASK: i32 = 2;
const ISLAND_CONFIG_BOUNDARY_TERMINAL: i32 = 3;
const ISLAND_CONFIG_ROOT_RULE: i32 = 4;
const ISLAND_CONFIG_REGION_RULE: i32 = 5;
const ISLAND_CONFIG_ROOT_FIELD: i32 = 6;
const ISLAND_CONFIG_ROOT_ACCEPTS_EMPTY: i32 = 7;
// `lex_all` returns a token count, so its failures are the negative values.
const LEX_STATUS_TOKEN_CAPACITY: i32 = -1;
const LEX_STATUS_MEMO_REQUIRED: i32 = -2;

extern "C" {
    static __heap_base: u8;
}

const MAX_SELF_LOOP_LUT_STATES: usize = 1024;
const MAX_U8_ASCII_STATES: usize = 254;
const MAX_ISLAND_FUSED_TERMINALS: usize = 256;

static mut PLAN_BASE: i32 = -1;
static mut PLAN_LENGTH: i32 = 0;
static mut PLAN_ALL_ACCEPTS_FAST: bool = false;
static mut RESOLVED_FAST_SPECS: [i32; MAX_SELF_LOOP_LUT_STATES] = [0; MAX_SELF_LOOP_LUT_STATES];
static mut SELF_LOOP_PLAN_GEN: u32 = 1;
static mut SELF_LOOP_LUT_GEN: [u32; MAX_SELF_LOOP_LUT_STATES] = [0; MAX_SELF_LOOP_LUT_STATES];
static mut SELF_LOOP_LUTS: [[u8; 16]; MAX_SELF_LOOP_LUT_STATES] =
    [[0; 16]; MAX_SELF_LOOP_LUT_STATES];
static mut ASCII_U8_PLAN_GEN: u32 = 0;
static mut ASCII_U8_TABLE: [u8; MAX_U8_ASCII_STATES * 128] = [0; MAX_U8_ASCII_STATES * 128];
static mut ISLAND_FUSED_PLAN_GEN: u32 = 0;
static mut ISLAND_FUSED_TRANS: [i32; MAX_ISLAND_FUSED_TERMINALS * 8] =
    [0; MAX_ISLAND_FUSED_TERMINALS * 8];

#[inline]
unsafe fn load_i32(addr: i32) -> i32 {
    core::ptr::read_unaligned(addr as usize as *const i32)
}

#[inline]
unsafe fn store_i32(addr: i32, value: i32) {
    core::ptr::write_unaligned(addr as usize as *mut i32, value);
}

#[inline]
unsafe fn load_u16(addr: i32) -> u32 {
    core::ptr::read_unaligned(addr as usize as *const u16) as u32
}

#[inline]
unsafe fn load_i16(addr: i32) -> i32 {
    core::ptr::read_unaligned(addr as usize as *const i16) as i32
}

#[inline]
unsafe fn load_u16_i32(addr: i32) -> i32 {
    core::ptr::read_unaligned(addr as usize as *const u16) as i32
}

#[inline]
fn loaded_plan_base() -> i32 {
    unsafe { PLAN_BASE }
}

#[inline]
fn header_at(base: i32, field: i32) -> i32 {
    unsafe { load_i32(base + field * 4) }
}

#[inline]
fn header(field: i32) -> i32 {
    let base = loaded_plan_base();
    if base < 0 {
        return 0;
    }
    header_at(base, field)
}

#[inline]
fn plan_addr(offset: i32) -> i32 {
    loaded_plan_base() + offset
}

#[inline]
fn compact_u16_offset(encoded: i32) -> i32 {
    -encoded - COMPACT_U16_OFFSET_BASE
}

#[inline]
fn compact_i16_offset(encoded: i32) -> i32 {
    -encoded - COMPACT_I16_OFFSET_TAG
}

#[inline]
fn is_compact_u16_offset(encoded: i32) -> bool {
    encoded <= -COMPACT_U16_OFFSET_BASE
}

#[inline]
fn is_compact_i16_offset(encoded: i32) -> bool {
    encoded < -1 && !is_compact_u16_offset(encoded)
}

#[inline]
fn table_value(encoded_base: i32, index: i32) -> i32 {
    if is_compact_u16_offset(encoded_base) {
        return unsafe { load_u16_i32(plan_addr(compact_u16_offset(encoded_base)) + index * 2) };
    }
    if is_compact_i16_offset(encoded_base) {
        return unsafe { load_i16(plan_addr(compact_i16_offset(encoded_base)) + index * 2) };
    }
    unsafe { load_i32(plan_addr(encoded_base) + index * 4) }
}

#[inline]
fn header_table_value(field: i32, index: i32) -> i32 {
    table_value(header(field), index)
}

#[inline]
fn align8(value: i32) -> i32 {
    (value + 7) & !7
}

#[no_mangle]
pub extern "C" fn abi_version() -> i32 {
    WASM_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn plan_version() -> i32 {
    header(PLAN_HEADER_PARSER_PLAN_VERSION)
}

#[no_mangle]
pub extern "C" fn semantics_version() -> i32 {
    RUNTIME_IMPLEMENTATION_VERSION
}

#[no_mangle]
pub extern "C" fn reset() {}

#[no_mangle]
pub extern "C" fn plan_buffer_base() -> i32 {
    unsafe { (&__heap_base as *const u8 as usize) as i32 }
}

#[no_mangle]
pub extern "C" fn input_base() -> i32 {
    let base = loaded_plan_base();
    if base < 0 {
        return 0;
    }
    align8(base + header(PLAN_HEADER_BYTE_LENGTH))
}

#[no_mangle]
pub extern "C" fn max_pages() -> i32 {
    MAX_WASM_PAGES
}

#[no_mangle]
pub extern "C" fn source_encoding() -> i32 {
    SOURCE_ENCODING_UTF16
}

#[no_mangle]
pub extern "C" fn span_unit() -> i32 {
    SPAN_UNIT_UTF16
}

#[no_mangle]
pub extern "C" fn lex_result_i32_count() -> i32 {
    LEX_RESULT_I32_COUNT
}

#[no_mangle]
pub extern "C" fn token_record_i32_count() -> i32 {
    TOKEN_RECORD_I32_COUNT
}

#[no_mangle]
pub extern "C" fn incremental_token_record_i32_count() -> i32 {
    INCREMENTAL_TOKEN_RECORD_I32_COUNT
}

#[no_mangle]
pub extern "C" fn island_result_i32_count() -> i32 {
    ISLAND_RESULT_I32_COUNT
}

#[no_mangle]
pub extern "C" fn host_ownership_model() -> i32 {
    HOST_OWNERSHIP_CALLER_MANAGED
}

#[no_mangle]
pub extern "C" fn result_lifetime_model() -> i32 {
    RESULT_LIFETIME_CALLER_BUFFER
}

#[no_mangle]
pub extern "C" fn load_plan(ptr: i32, len: i32) -> i32 {
    if ptr <= 0 {
        return 0;
    }
    if ptr & 3 != 0 {
        return 0;
    }
    if len < PLAN_HEADER_BYTES {
        return 0;
    }
    if header_at(ptr, PLAN_HEADER_MAGIC) != PLAN_MAGIC {
        return 0;
    }
    if header_at(ptr, PLAN_HEADER_FORMAT_VERSION) != PLAN_FORMAT_VERSION {
        return 0;
    }
    let core_byte_length = header_at(ptr, PLAN_HEADER_BYTE_LENGTH);
    if core_byte_length < PLAN_HEADER_BYTES {
        return 0;
    }
    if core_byte_length > len {
        return 0;
    }
    // The DFA start state is an explicit header slot rather than an assumed 0.
    // Reject a plan whose start state is not a real state instead of walking
    // the transition table from an address that does not belong to a state.
    let start_state = header_at(ptr, PLAN_HEADER_DFA_START_STATE);
    let dfa_state_count = header_at(ptr, PLAN_HEADER_DFA_STATE_COUNT);
    if start_state < 0 || start_state >= dfa_state_count {
        return 0;
    }
    let island_state_count = header_at(ptr, PLAN_HEADER_ISLAND_STATE_COUNT);
    let island_plan = header_at(ptr, PLAN_HEADER_ISLAND_PLAN);
    if !(0..=7).contains(&island_state_count) {
        return 0;
    }
    if island_state_count == 0 && island_plan != 0 {
        return 0;
    }
    if island_state_count > 0
        && !island_plan_is_valid(ptr, core_byte_length, island_plan, island_state_count)
    {
        return 0;
    }
    let all_accepts_fast =
        plan_all_accepts_are_fast(ptr, core_byte_length, dfa_state_count);
    unsafe {
        PLAN_BASE = ptr;
        PLAN_LENGTH = len;
        PLAN_ALL_ACCEPTS_FAST = all_accepts_fast;
        SELF_LOOP_PLAN_GEN = SELF_LOOP_PLAN_GEN.wrapping_add(1);
        if SELF_LOOP_PLAN_GEN == 0 {
            let mut i = 0;
            while i < MAX_SELF_LOOP_LUT_STATES {
                SELF_LOOP_LUT_GEN[i] = 0;
                i += 1;
            }
            SELF_LOOP_PLAN_GEN = 1;
        }
    }
    1
}

fn decode_table_bounds(
    encoded: i32,
    count: i32,
    core_byte_length: i32,
) -> Option<(i32, i32)> {
    let (off, elem_bytes, kind) = if is_compact_u16_offset(encoded) {
        (compact_u16_offset(encoded), 2_i64, 1_i32)
    } else if is_compact_i16_offset(encoded) {
        (compact_i16_offset(encoded), 2_i64, 2_i32)
    } else {
        (encoded, 4_i64, 0_i32)
    };
    if off < PLAN_HEADER_BYTES
        || count < 0
        || (off as i64) + (count as i64) * elem_bytes > core_byte_length as i64
    {
        return None;
    }
    Some((off, kind))
}

#[inline]
fn read_decoded_table_elem(base: i32, off: i32, kind: i32, index: i32) -> i32 {
    if kind == 1 {
        unsafe { load_u16_i32(base + off + index * 2) }
    } else if kind == 2 {
        unsafe { load_i16(base + off + index * 2) }
    } else {
        unsafe { load_i32(base + off + index * 4) }
    }
}

fn plan_all_accepts_are_fast(base: i32, core_byte_length: i32, state_count: i32) -> bool {
    if state_count <= 0 || (state_count as usize) > MAX_SELF_LOOP_LUT_STATES {
        return false;
    }
    let spec_count = header_at(base, PLAN_HEADER_SPEC_COUNT);
    if spec_count < 0 {
        return false;
    }
    let fast_specs_off = header_at(base, PLAN_HEADER_FAST_SPECS);
    if fast_specs_off < PLAN_HEADER_BYTES
        || (fast_specs_off as i64) + (state_count as i64) * 4 > core_byte_length as i64
    {
        return false;
    }
    let Some((rows_off, rows_kind)) = decode_table_bounds(
        header_at(base, PLAN_HEADER_ACCEPT_CANDIDATE_ROWS),
        state_count + 1,
        core_byte_length,
    ) else {
        return false;
    };
    let cand_total = read_decoded_table_elem(base, rows_off, rows_kind, state_count);
    let Some((cands_off, cands_kind)) = decode_table_bounds(
        header_at(base, PLAN_HEADER_ACCEPT_CANDIDATES),
        cand_total,
        core_byte_length,
    ) else {
        return false;
    };
    let Some((flags_off, flags_kind)) = decode_table_bounds(
        header_at(base, PLAN_HEADER_SPEC_FLAGS),
        spec_count,
        core_byte_length,
    ) else {
        return false;
    };
    let Some((not_follow_off, not_follow_kind)) = decode_table_bounds(
        header_at(base, PLAN_HEADER_SPEC_NOT_FOLLOW_STARTS),
        spec_count,
        core_byte_length,
    ) else {
        return false;
    };
    let Some((word_rows_off, word_rows_kind)) = decode_table_bounds(
        header_at(base, PLAN_HEADER_SPEC_WORD_ROWS),
        spec_count + 1,
        core_byte_length,
    ) else {
        return false;
    };

    let fast_specs_ptr = base + fast_specs_off;
    let mut state = 0;
    while state < state_count {
        let mut resolved = unsafe { load_i32(fast_specs_ptr + state * 4) };
        if resolved < 0 {
            let start = read_decoded_table_elem(base, rows_off, rows_kind, state);
            let stop = read_decoded_table_elem(base, rows_off, rows_kind, state + 1);
            if start < stop {
                if start < 0 || start >= cand_total {
                    return false;
                }
                let cand0 = read_decoded_table_elem(base, cands_off, cands_kind, start);
                if cand0 < 0 || cand0 >= spec_count {
                    return false;
                }
                let flags = read_decoded_table_elem(base, flags_off, flags_kind, cand0);
                let not_follow =
                    read_decoded_table_elem(base, not_follow_off, not_follow_kind, cand0);
                let word_start =
                    read_decoded_table_elem(base, word_rows_off, word_rows_kind, cand0);
                let word_end =
                    read_decoded_table_elem(base, word_rows_off, word_rows_kind, cand0 + 1);
                if (flags & (SPEC_FLAG_HAS_FOLLOW | SPEC_FLAG_FOLLOW_EOF)) != 0
                    || not_follow >= 0
                    || word_start != word_end
                {
                    return false;
                }
                resolved = cand0;
            }
        }
        unsafe {
            RESOLVED_FAST_SPECS[state as usize] = resolved;
        }
        state += 1;
    }
    true
}

#[no_mangle]
pub extern "C" fn lex_one(src: i32, len: i32, offset: i32, result: i32) -> i32 {
    let tables = LexerTables::new();
    let mut state = tables.start_state;
    let mut index = offset;
    let mut best_spec = -1;
    let mut best_end = offset;

    while index < len {
        let decoded = decode_code_point(src, index, len);
        let target = transition(&tables, state, decoded.code_point);
        if target < 0 {
            break;
        }
        index += decoded.width;
        state = target;
        let mut dependency_end = index;
        let accept = selected_global_spec_tracked(
            &tables,
            src,
            len,
            index,
            state,
            &mut dependency_end,
        );
        if accept >= 0 {
            best_spec = accept;
            best_end = index;
        }
    }

    if best_spec >= 0 {
        unsafe {
            store_i32(result, best_spec);
            store_i32(result + 4, best_end);
        }
        return 1;
    }
    0
}

/// i32 words of failure memo one source position needs: one bit per DFA state.
///
/// The memo is keyed by (position, state), NOT by position alone. A memo keyed
/// by position can hold only one state per position, so scans that reach the
/// same position in different states evict each other and no scan ever hits -
/// which is exactly what happens on any grammar with a repeated group that can
/// fail late (`/([0-9a-f][0-9a-f])+;/`, `/([A-Za-z0-9+\/]{4})+=/`, `/(aa)*b/`).
/// See `docs/performance.md`.
///
/// Hosts size the memo buffer with this rather than by reading the plan
/// header, so the bitset layout stays private to the engine.
#[no_mangle]
pub extern "C" fn lex_memo_i32_per_position() -> i32 {
    let states = header(PLAN_HEADER_DFA_STATE_COUNT);
    if states <= 0 {
        return 0;
    }
    (states + 31) / 32
}

/// i32 the memo buffer must hold for a source of `len` code units under the
/// currently loaded plan, or `-1` when that does not fit in an i32.
///
/// `len + 1` scan positions, because a scan can stop at end of input and that
/// configuration is worth memoising too.
fn memo_i32_count(len: i32) -> i32 {
    if len < 0 {
        return 0;
    }
    let words = lex_memo_i32_per_position();
    if words <= 0 {
        return 0;
    }
    let total = ((len as i64) + 1) * (words as i64);
    // Bounded by i32 BYTES rather than i32 words, so `memo_word_address` cannot
    // overflow the offset it computes.
    if total > (i32::MAX / 4) as i64 {
        return -1;
    }
    total as i32
}

/// Address of the memo word holding the bit for (`position`, `state`).
fn memo_word_address(memo: i32, words: i32, position: i32, state: i32) -> i32 {
    memo + (position * words + (state >> 5)) * 4
}

/// True when a previous scan in THIS call proved that arriving at `position` in
/// `state` cannot accept before the scan dies.
fn memo_is_set(memo: i32, words: i32, position: i32, state: i32) -> bool {
    // A plan whose transition table names a state outside the declared state
    // count would index past the bitset, so the width is enforced here rather
    // than assumed. Such a state is simply never memoised.
    if state < 0 || state >= words * 32 {
        return false;
    }
    let word = unsafe { load_i32(memo_word_address(memo, words, position, state)) };
    word & (1 << (state & 31)) != 0
}

fn memo_set(memo: i32, words: i32, position: i32, state: i32) {
    if state < 0 || state >= words * 32 {
        return;
    }
    let address = memo_word_address(memo, words, position, state);
    let word = unsafe { load_i32(address) };
    unsafe { store_i32(address, word | (1 << (state & 31))) };
}

#[target_feature(enable = "simd128")]
unsafe fn memo_clear(memo: i32, word_count: i32) {
    if word_count < 4 {
        if word_count > 0 {
            store_i32(memo, 0);
        }
        if word_count > 1 {
            store_i32(memo + 4, 0);
        }
        if word_count > 2 {
            store_i32(memo + 8, 0);
        }
        return;
    }

    let mut index = 0;
    let zeroes = i32x4_splat(0);
    while index + 16 <= word_count {
        let address = memo + index * 4;
        v128_store(address as usize as *mut v128, zeroes);
        v128_store((address + 16) as usize as *mut v128, zeroes);
        v128_store((address + 32) as usize as *mut v128, zeroes);
        v128_store((address + 48) as usize as *mut v128, zeroes);
        index += 16;
    }
    while index + 4 <= word_count {
        let address = memo + index * 4;
        v128_store(address as usize as *mut v128, zeroes);
        index += 4;
    }
    if index < word_count {
        let address = memo + (word_count - 4) * 4;
        v128_store(address as usize as *mut v128, zeroes);
    }
}

/// Longest-match-with-restart tokenizer with a (position, state) failure memo.
///
/// Without the memo this is O(n^2): a scan that runs far past its last
/// accepting position throws that suffix away and the next token rescans it.
/// No dead-state or reachability prune can fire on the shapes that trigger it -
/// the parked states all have outgoing edges and can all still reach an accept.
/// See `docs/performance.md`.
///
/// The memo records, for source positions a scan visited AFTER its last accept,
/// the DFA state it was in. Arriving at the same position in the same state
/// again is the same deterministic future over the same input - `transition`
/// and `selected_global_spec` both depend only on `(src, len, position, state)`
/// - so it cannot accept either and the scan stops. Every tail step therefore
///   either lands on a (position, state) pair never seen before in this call or
///   ends the scan, which bounds total scan work at `O(len * stateCount)`.
///
/// The memo is exact in the direction that matters: a set bit is a true fact
/// about the input, so it can only stop a scan that was going to fail anyway,
/// and a bit that is never set only costs speed. Emitted records are unchanged,
/// `acceptingState` included, because the memo is consulted only strictly past
/// `best_end`, which is after `best_spec`, `best_end` and `best_state` are
/// settled for the token being cut.
///
/// It is switched on lazily. Until a call has thrown away more scan steps than
/// the source has code units the memo is neither read nor written and not even
/// zeroed, so ordinary source - which does run past its last accept whenever a
/// token is a proper prefix of a longer one - pays one compare per DFA step and
/// nothing else. That bounds the pre-memo waste at `O(len)`.
#[no_mangle]
pub extern "C" fn lex_all(
    src: i32,
    len: i32,
    _mode: i32,
    tokens: i32,
    token_capacity: i32,
    memo: i32,
    memo_capacity: i32,
) -> i32 {
    if token_capacity < len {
        return LEX_STATUS_TOKEN_CAPACITY;
    }
    if len <= 0 {
        return 0;
    }
    let mut cursor = RawLexerCursor::new(len, memo, memo_capacity);
    if !cursor.memo_enabled && cursor.memo_required < 0 {
        return LEX_STATUS_MEMO_REQUIRED;
    }
    if !cursor.memo_enabled && cursor.tables.all_accepts_fast && cursor.tables.ascii_i16_ptr > 0 {
        if cursor.tables.state_count > 0 && (cursor.tables.state_count as usize) <= MAX_U8_ASCII_STATES {
            return lex_all_fast_ascii_u8(&cursor.tables, src, len, tokens, cursor.memo_words);
        }
        return lex_all_fast_ascii_i16(&cursor.tables, src, len, tokens, cursor.memo_words);
    }
    let mut count = 0;
    let mut out_ptr = (tokens as u32) as usize;
    let mut token = EMPTY_RAW_TOKEN;
    if cursor.memo_enabled {
        loop {
            let status = next_raw_token::<false, true>(&mut cursor, src, len, &mut token);
            if status == 0 {
                return count;
            }
            if status == LEX_STATUS_MEMO_REQUIRED {
                return LEX_STATUS_MEMO_REQUIRED;
            }
            unsafe {
                core::ptr::write_unaligned(out_ptr as *mut i32, token.spec);
                core::ptr::write_unaligned((out_ptr + 4) as *mut i32, token.start);
                core::ptr::write_unaligned((out_ptr + 8) as *mut i32, token.end);
                core::ptr::write_unaligned((out_ptr + 12) as *mut i32, token.accepting_state);
            }
            out_ptr += 16;
            count += 1;
        }
    } else {
        loop {
            let status = next_raw_token::<false, false>(&mut cursor, src, len, &mut token);
            if status == 0 {
                return count;
            }
            if status == LEX_STATUS_MEMO_REQUIRED {
                return LEX_STATUS_MEMO_REQUIRED;
            }
            unsafe {
                core::ptr::write_unaligned(out_ptr as *mut i32, token.spec);
                core::ptr::write_unaligned((out_ptr + 4) as *mut i32, token.start);
                core::ptr::write_unaligned((out_ptr + 8) as *mut i32, token.end);
                core::ptr::write_unaligned((out_ptr + 12) as *mut i32, token.accepting_state);
            }
            out_ptr += 16;
            count += 1;
        }
    }
}

#[cold]
#[inline(never)]
fn step_non_ascii(
    tables: &LexerTables,
    state: i32,
    src: i32,
    len: i32,
    index: i32,
    unit: u32,
) -> (i32, usize) {
    let mut code_point = unit;
    let mut width_bytes: usize = 2;
    if (0xd800..=0xdbff).contains(&unit) && index + 1 < len {
        let next = unsafe { load_u16(src + (index + 1) * 2) };
        if (0xdc00..=0xdfff).contains(&next) {
            code_point = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x1_0000;
            width_bytes = 4;
        }
    }
    let target = transition_csr(tables, state, code_point as i32);
    (target, width_bytes)
}

#[cold]
#[inline(never)]
fn build_self_loop_lut(ascii_ptr: usize, state: i32, gen: u32) {
    let s = state as usize;
    let row_ptr = ascii_ptr + (s << 8);
    let mut lut = [0u8; 16];
    let mut c = 0usize;
    while c < 128 {
        let target = unsafe { core::ptr::read_unaligned((row_ptr + (c << 1)) as *const i16) as i32 };
        if target == state {
            lut[c & 15] |= 1u8 << (c >> 4);
        }
        c += 1;
    }
    unsafe {
        SELF_LOOP_LUTS[s] = lut;
        SELF_LOOP_LUT_GEN[s] = gen;
    }
}

#[target_feature(enable = "simd128")]
#[inline]
unsafe fn simd_skip_self_loop(mut ptr: usize, src_end: usize, state: usize) -> usize {
    let lut = v128_load(core::ptr::addr_of!(SELF_LOOP_LUTS[state]) as *const v128);
    let clamp_128 = u16x8_splat(128);
    let low_nib_mask = u16x8_splat(0x000F);
    let low_byte_mask = u16x8_splat(0x00FF);
    let zero = u16x8_splat(0);
    let bit_lut = u8x16(1, 2, 4, 8, 16, 32, 64, 128, 0, 0, 0, 0, 0, 0, 0, 0);
    while ptr + 16 <= src_end {
        let v = v128_load(ptr as *const v128);
        let clamped = u16x8_min(v, clamp_128);
        let hi_bit = i8x16_swizzle(bit_lut, u16x8_shr(clamped, 4));
        let lo_mask = i8x16_swizzle(lut, v128_and(clamped, low_nib_mask));
        let hit = v128_and(v128_and(hi_bit, lo_mask), low_byte_mask);
        let fail_mask = i16x8_bitmask(u16x8_eq(hit, zero));
        if fail_mask != 0 {
            return ptr + ((fail_mask.trailing_zeros() as usize) << 1);
        }
        ptr += 16;
    }
    ptr
}

#[cold]
#[inline(never)]
fn ensure_ascii_u8_table(ascii_i16_ptr: usize, state_count: i32, plan_gen: u32) {
    let total = (state_count as usize) << 7;
    let dst = core::ptr::addr_of_mut!(ASCII_U8_TABLE) as *mut u8;
    let mut i = 0usize;
    while i < total {
        let t = unsafe { core::ptr::read_unaligned((ascii_i16_ptr + (i << 1)) as *const i16) as i32 };
        let b = if (t as u32) < (state_count as u32) {
            t as u8
        } else {
            0xFF
        };
        unsafe {
            *dst.add(i) = b;
        }
        i += 1;
    }
    unsafe {
        ASCII_U8_PLAN_GEN = plan_gen;
    }
}

#[cold]
#[inline(never)]
fn build_self_loop_lut_u8(ascii_u8_ptr: usize, state: i32, gen: u32) {
    let s = state as usize;
    let row_ptr = ascii_u8_ptr + (s << 7);
    let target_byte = state as u8;
    let mut lut = [0u8; 16];
    let mut c = 0usize;
    while c < 128 {
        let b = unsafe { *((row_ptr + c) as *const u8) };
        if b == target_byte {
            lut[c & 15] |= 1u8 << (c >> 4);
        }
        c += 1;
    }
    unsafe {
        SELF_LOOP_LUTS[s] = lut;
        SELF_LOOP_LUT_GEN[s] = gen;
    }
}

fn lex_all_fast_ascii_u8(
    tables: &LexerTables,
    src: i32,
    len: i32,
    tokens: i32,
    memo_words: i32,
) -> i32 {
    let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
    if unsafe { ASCII_U8_PLAN_GEN } != plan_gen {
        ensure_ascii_u8_table(
            (tables.ascii_i16_ptr as u32) as usize,
            tables.state_count,
            plan_gen,
        );
    }
    let src_base = (src as u32) as usize;
    let src_end = src_base + ((len as u32 as usize) << 1);
    let ascii_u8_ptr = core::ptr::addr_of!(ASCII_U8_TABLE) as usize;
    let fast_specs_ptr = (tables.fast_specs as u32) as usize;
    let start_state = tables.start_state;
    let state_count = tables.state_count as u32;
    let len_i64 = len as i64;
    let mut offset_ptr = src_base;
    let mut out_ptr = (tokens as u32) as usize;
    let mut count = 0_i32;
    let mut wasted = 0_i64;

    while offset_ptr < src_end {
        let start_ptr = offset_ptr;
        let mut ptr = start_ptr;
        let mut state = start_state;
        let mut best_spec = -1_i32;
        let mut best_end_ptr = start_ptr;
        let mut best_state = -1_i32;

        while ptr < src_end {
            let unit = unsafe { core::ptr::read_unaligned(ptr as *const u16) as u32 };
            let target: i32;
            let next_ptr: usize;
            if unit < 128 {
                let cell = ascii_u8_ptr + ((state as usize) << 7) + (unit as usize);
                target = unsafe { *(cell as *const u8) as i32 };
                next_ptr = ptr + 2;
            } else {
                let (t, width_bytes) = step_non_ascii(
                    tables,
                    state,
                    src,
                    len,
                    ((ptr - src_base) >> 1) as i32,
                    unit,
                );
                target = t;
                next_ptr = ptr + width_bytes;
            }
            if (target as u32) >= state_count {
                break;
            }
            let prev_state = state;
            ptr = next_ptr;
            state = target;
            if state == prev_state && ptr + 16 <= src_end {
                let s = state as usize;
                if unsafe { SELF_LOOP_LUT_GEN[s] } != plan_gen {
                    build_self_loop_lut_u8(ascii_u8_ptr, state, plan_gen);
                }
                ptr = unsafe { simd_skip_self_loop(ptr, src_end, s) };
            }
            let accept = unsafe {
                core::ptr::read_unaligned((fast_specs_ptr + ((state as usize) << 2)) as *const i32)
            };
            if accept >= 0 {
                best_spec = accept;
                best_end_ptr = ptr;
                best_state = state;
            }
        }

        if ptr != best_end_ptr {
            wasted += ((ptr - best_end_ptr) >> 1) as i64;
            if memo_words > 0 && wasted > len_i64 {
                return LEX_STATUS_MEMO_REQUIRED;
            }
        }

        let start_idx = ((start_ptr - src_base) >> 1) as i32;
        let spec: i32;
        let end_idx: i32;
        if best_spec >= 0 {
            spec = best_spec;
            end_idx = ((best_end_ptr - src_base) >> 1) as i32;
            offset_ptr = best_end_ptr;
        } else {
            let decoded = decode_code_point(src, start_idx, len);
            spec = -1;
            end_idx = start_idx + decoded.width;
            offset_ptr = start_ptr + ((decoded.width as usize) << 1);
        }

        unsafe {
            let lo = (spec as u32 as u64) | ((start_idx as u32 as u64) << 32);
            let hi = (end_idx as u32 as u64) | ((best_state as u32 as u64) << 32);
            core::ptr::write_unaligned(out_ptr as *mut u64, lo);
            core::ptr::write_unaligned((out_ptr + 8) as *mut u64, hi);
        }
        out_ptr += 16;
        count += 1;
    }
    count
}

fn lex_incremental_fast_ascii_u8(
    tables: &LexerTables,
    src: i32,
    len: i32,
    start: i32,
    minimum_end: i32,
    tokens: i32,
    memo_words: i32,
) -> i32 {
    let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
    if unsafe { ASCII_U8_PLAN_GEN } != plan_gen {
        ensure_ascii_u8_table(
            (tables.ascii_i16_ptr as u32) as usize,
            tables.state_count,
            plan_gen,
        );
    }
    let src_base = (src as u32) as usize;
    let src_end = src_base + ((len as u32 as usize) << 1);
    let min_end_ptr = src_base + ((minimum_end as u32 as usize) << 1);
    let ascii_u8_ptr = core::ptr::addr_of!(ASCII_U8_TABLE) as usize;
    let fast_specs_ptr = (tables.fast_specs as u32) as usize;
    let start_state = tables.start_state;
    let state_count = tables.state_count as u32;
    let len_i64 = len as i64;
    let mut offset_ptr = src_base + ((start as u32 as usize) << 1);
    let mut out_ptr = (tokens as u32) as usize;
    let mut count = 0_i32;
    let mut wasted = 0_i64;

    while offset_ptr < min_end_ptr {
        let start_ptr = offset_ptr;
        let mut ptr = start_ptr;
        let mut state = start_state;
        let mut best_spec = -1_i32;
        let mut best_end_ptr = start_ptr;
        let mut best_state = -1_i32;
        let mut dependency_end_ptr = start_ptr;

        while ptr < src_end {
            let unit = unsafe { core::ptr::read_unaligned(ptr as *const u16) as u32 };
            let target: i32;
            let next_ptr: usize;
            if unit < 128 {
                let cell = ascii_u8_ptr + ((state as usize) << 7) + (unit as usize);
                target = unsafe { *(cell as *const u8) as i32 };
                next_ptr = ptr + 2;
            } else {
                let (t, width_bytes) = step_non_ascii(
                    tables,
                    state,
                    src,
                    len,
                    ((ptr - src_base) >> 1) as i32,
                    unit,
                );
                target = t;
                next_ptr = ptr + width_bytes;
            }
            if next_ptr > dependency_end_ptr {
                dependency_end_ptr = next_ptr;
            }
            if (target as u32) >= state_count {
                break;
            }
            let prev_state = state;
            ptr = next_ptr;
            state = target;
            if state == prev_state && ptr + 16 <= src_end {
                let s = state as usize;
                if unsafe { SELF_LOOP_LUT_GEN[s] } != plan_gen {
                    build_self_loop_lut_u8(ascii_u8_ptr, state, plan_gen);
                }
                ptr = unsafe { simd_skip_self_loop(ptr, src_end, s) };
                if ptr > dependency_end_ptr {
                    dependency_end_ptr = ptr;
                }
            }
            let accept = unsafe {
                core::ptr::read_unaligned((fast_specs_ptr + ((state as usize) << 2)) as *const i32)
            };
            if accept >= 0 {
                best_spec = accept;
                best_end_ptr = ptr;
                best_state = state;
            }
        }

        if ptr != best_end_ptr {
            wasted += ((ptr - best_end_ptr) >> 1) as i64;
            if memo_words > 0 && wasted > len_i64 {
                return LEX_STATUS_MEMO_REQUIRED;
            }
        }

        let start_idx = ((start_ptr - src_base) >> 1) as i32;
        let spec: i32;
        let end_idx: i32;
        if best_spec >= 0 {
            spec = best_spec;
            end_idx = ((best_end_ptr - src_base) >> 1) as i32;
            offset_ptr = best_end_ptr;
        } else {
            let decoded = decode_code_point(src, start_idx, len);
            spec = -1;
            end_idx = start_idx + decoded.width;
            offset_ptr = start_ptr + ((decoded.width as usize) << 1);
        }
        let dep_idx = ((dependency_end_ptr - src_base) >> 1) as i32;

        unsafe {
            let lo = (spec as u32 as u64) | ((start_idx as u32 as u64) << 32);
            let hi = (end_idx as u32 as u64) | ((best_state as u32 as u64) << 32);
            core::ptr::write_unaligned(out_ptr as *mut u64, lo);
            core::ptr::write_unaligned((out_ptr + 8) as *mut u64, hi);
            core::ptr::write_unaligned((out_ptr + 16) as *mut i32, dep_idx);
        }
        out_ptr += 20;
        count += 1;
    }
    count
}

fn lex_all_fast_ascii_i16(
    tables: &LexerTables,
    src: i32,
    len: i32,
    tokens: i32,
    memo_words: i32,
) -> i32 {
    let src_base = (src as u32) as usize;
    let src_end = src_base + ((len as u32 as usize) << 1);
    let ascii_ptr = (tables.ascii_i16_ptr as u32) as usize;
    let fast_specs_ptr = (tables.fast_specs as u32) as usize;
    let start_state = tables.start_state;
    let state_count = tables.state_count as u32;
    let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
    let len_i64 = len as i64;
    let mut offset_ptr = src_base;
    let mut out_ptr = (tokens as u32) as usize;
    let mut count = 0_i32;
    let mut wasted = 0_i64;

    while offset_ptr < src_end {
        let start_ptr = offset_ptr;
        let mut ptr = start_ptr;
        let mut state = start_state;
        let mut best_spec = -1_i32;
        let mut best_end_ptr = start_ptr;
        let mut best_state = -1_i32;

        while ptr < src_end {
            let unit = unsafe { core::ptr::read_unaligned(ptr as *const u16) as u32 };
            let target: i32;
            let next_ptr: usize;
            if unit < 128 {
                let cell = ascii_ptr + ((state as usize) << 8) + ((unit as usize) << 1);
                target = unsafe { core::ptr::read_unaligned(cell as *const i16) as i32 };
                next_ptr = ptr + 2;
            } else {
                let (t, width_bytes) = step_non_ascii(
                    tables,
                    state,
                    src,
                    len,
                    ((ptr - src_base) >> 1) as i32,
                    unit,
                );
                target = t;
                next_ptr = ptr + width_bytes;
            }
            if (target as u32) >= state_count {
                break;
            }
            let prev_state = state;
            ptr = next_ptr;
            state = target;
            if state == prev_state
                && ptr + 16 <= src_end
                && (state as usize) < MAX_SELF_LOOP_LUT_STATES
            {
                let s = state as usize;
                if unsafe { SELF_LOOP_LUT_GEN[s] } != plan_gen {
                    build_self_loop_lut(ascii_ptr, state, plan_gen);
                }
                ptr = unsafe { simd_skip_self_loop(ptr, src_end, s) };
            }
            let accept = unsafe {
                core::ptr::read_unaligned((fast_specs_ptr + ((state as usize) << 2)) as *const i32)
            };
            if accept >= 0 {
                best_spec = accept;
                best_end_ptr = ptr;
                best_state = state;
            }
        }

        if ptr != best_end_ptr {
            wasted += ((ptr - best_end_ptr) >> 1) as i64;
            if memo_words > 0 && wasted > len_i64 {
                return LEX_STATUS_MEMO_REQUIRED;
            }
        }

        let start_idx = ((start_ptr - src_base) >> 1) as i32;
        let spec: i32;
        let end_idx: i32;
        if best_spec >= 0 {
            spec = best_spec;
            end_idx = ((best_end_ptr - src_base) >> 1) as i32;
            offset_ptr = best_end_ptr;
        } else {
            let decoded = decode_code_point(src, start_idx, len);
            spec = -1;
            end_idx = start_idx + decoded.width;
            offset_ptr = start_ptr + ((decoded.width as usize) << 1);
        }

        unsafe {
            core::ptr::write_unaligned(out_ptr as *mut i32, spec);
            core::ptr::write_unaligned((out_ptr + 4) as *mut i32, start_idx);
            core::ptr::write_unaligned((out_ptr + 8) as *mut i32, end_idx);
            core::ptr::write_unaligned((out_ptr + 12) as *mut i32, best_state);
        }
        out_ptr += 16;
        count += 1;
    }
    count
}

fn lex_incremental_fast_ascii_i16(
    tables: &LexerTables,
    src: i32,
    len: i32,
    start: i32,
    minimum_end: i32,
    tokens: i32,
    memo_words: i32,
) -> i32 {
    let src_base = (src as u32) as usize;
    let src_end = src_base + ((len as u32 as usize) << 1);
    let min_end_ptr = src_base + ((minimum_end as u32 as usize) << 1);
    let ascii_ptr = (tables.ascii_i16_ptr as u32) as usize;
    let fast_specs_ptr = (tables.fast_specs as u32) as usize;
    let start_state = tables.start_state;
    let state_count = tables.state_count as u32;
    let len_i64 = len as i64;
    let mut offset_ptr = src_base + ((start as u32 as usize) << 1);
    let mut out_ptr = (tokens as u32) as usize;
    let mut count = 0_i32;
    let mut wasted = 0_i64;

    while offset_ptr < min_end_ptr {
        let start_ptr = offset_ptr;
        let mut ptr = start_ptr;
        let mut state = start_state;
        let mut best_spec = -1_i32;
        let mut best_end_ptr = start_ptr;
        let mut best_state = -1_i32;
        let mut dependency_end_ptr = start_ptr;

        while ptr < src_end {
            let unit = unsafe { core::ptr::read_unaligned(ptr as *const u16) as u32 };
            let target: i32;
            let next_ptr: usize;
            if unit < 128 {
                let cell = ascii_ptr + ((state as usize) << 8) + ((unit as usize) << 1);
                target = unsafe { core::ptr::read_unaligned(cell as *const i16) as i32 };
                next_ptr = ptr + 2;
            } else {
                let (t, width_bytes) = step_non_ascii(
                    tables,
                    state,
                    src,
                    len,
                    ((ptr - src_base) >> 1) as i32,
                    unit,
                );
                target = t;
                next_ptr = ptr + width_bytes;
            }
            if next_ptr > dependency_end_ptr {
                dependency_end_ptr = next_ptr;
            }
            if (target as u32) >= state_count {
                break;
            }
            let prev_state = state;
            ptr = next_ptr;
            state = target;
            if state == prev_state
                && ptr + 16 <= src_end
                && (state as usize) < MAX_SELF_LOOP_LUT_STATES
            {
                let s = state as usize;
                let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
                if unsafe { SELF_LOOP_LUT_GEN[s] } != plan_gen {
                    build_self_loop_lut(ascii_ptr, state, plan_gen);
                }
                ptr = unsafe { simd_skip_self_loop(ptr, src_end, s) };
                if ptr > dependency_end_ptr {
                    dependency_end_ptr = ptr;
                }
            }
            let accept = unsafe {
                core::ptr::read_unaligned((fast_specs_ptr + ((state as usize) << 2)) as *const i32)
            };
            if accept >= 0 {
                best_spec = accept;
                best_end_ptr = ptr;
                best_state = state;
            }
        }

        if ptr != best_end_ptr {
            wasted += ((ptr - best_end_ptr) >> 1) as i64;
            if memo_words > 0 && wasted > len_i64 {
                return LEX_STATUS_MEMO_REQUIRED;
            }
        }

        let start_idx = ((start_ptr - src_base) >> 1) as i32;
        let spec: i32;
        let end_idx: i32;
        if best_spec >= 0 {
            spec = best_spec;
            end_idx = ((best_end_ptr - src_base) >> 1) as i32;
            offset_ptr = best_end_ptr;
        } else {
            let decoded = decode_code_point(src, start_idx, len);
            spec = -1;
            end_idx = start_idx + decoded.width;
            offset_ptr = start_ptr + ((decoded.width as usize) << 1);
        }
        let dep_idx = ((dependency_end_ptr - src_base) >> 1) as i32;

        unsafe {
            core::ptr::write_unaligned(out_ptr as *mut i32, spec);
            core::ptr::write_unaligned((out_ptr + 4) as *mut i32, start_idx);
            core::ptr::write_unaligned((out_ptr + 8) as *mut i32, end_idx);
            core::ptr::write_unaligned((out_ptr + 12) as *mut i32, best_state);
            core::ptr::write_unaligned((out_ptr + 16) as *mut i32, dep_idx);
        }
        out_ptr += 20;
        count += 1;
    }
    count
}

#[derive(Clone, Copy)]
struct RawToken {
    spec: i32,
    start: i32,
    end: i32,
    accepting_state: i32,
    dependency_end: i32,
}

const EMPTY_RAW_TOKEN: RawToken = RawToken {
    spec: -2,
    start: 0,
    end: 0,
    accepting_state: -1,
    dependency_end: 0,
};

struct RawLexerCursor {
    tables: LexerTables,
    offset: i32,
    memo: i32,
    memo_words: i32,
    memo_required: i32,
    memo_enabled: bool,
    wasted: i64,
}

impl RawLexerCursor {
    #[inline]
    fn new(len: i32, memo: i32, memo_capacity: i32) -> RawLexerCursor {
        RawLexerCursor::new_at(0, len, memo, memo_capacity)
    }

    #[inline]
    fn new_at(offset: i32, len: i32, memo: i32, memo_capacity: i32) -> RawLexerCursor {
        let memo_required = memo_i32_count(len);
        let memo_words = lex_memo_i32_per_position();
        let mut memo_enabled = false;
        if memo > 0 && memo_required > 0 && memo_capacity >= memo_required {
            unsafe { memo_clear(memo, memo_required) };
            memo_enabled = true;
        }
        RawLexerCursor {
            tables: LexerTables::new(),
            offset,
            memo,
            memo_words,
            memo_required,
            memo_enabled,
            wasted: 0,
        }
    }
}

#[inline(always)]
fn next_raw_token<const TRACK_DEPENDENCY: bool, const MEMO_ENABLED: bool>(
    cursor: &mut RawLexerCursor,
    src: i32,
    len: i32,
    token: &mut RawToken,
) -> i32 {
    if cursor.offset >= len {
        return 0;
    }

    let start_state = cursor.tables.start_state;
    let start = cursor.offset;
    let mut state = start_state;
    let mut index = start;
    let mut best_spec = -1;
    let mut best_end = start;
    let mut best_state = -1;
    let mut dependency_end = start;
    let mut memo_floor = start;

    while index < len {
        let decoded = decode_code_point(src, index, len);
        if TRACK_DEPENDENCY {
            dependency_end = dependency_end.max(index + decoded.width);
        }
        let target = transition(&cursor.tables, state, decoded.code_point);
        if target < 0 {
            break;
        }
        index += decoded.width;
        state = target;
        if MEMO_ENABLED && index > memo_floor
            && memo_is_set(cursor.memo, cursor.memo_words, index, state)
        {
            // The memo bit summarizes a failed scan over an unknown-length
            // suffix. Incremental callers need a conservative dependency
            // bound for this record, so retain the whole remaining source.
            dependency_end = len;
            break;
        }
        let accept = selected_global_spec_tracked(
            &cursor.tables,
            src,
            len,
            index,
            state,
            &mut dependency_end,
        );
        if accept >= 0 {
            best_spec = accept;
            best_end = index;
            best_state = state;
            if MEMO_ENABLED {
                memo_floor = index;
            }
        }
    }

    let scan_end = index;
    if MEMO_ENABLED {
        let mut memo_index = best_end;
        let mut memo_state = start_state;
        if best_spec >= 0 {
            memo_state = best_state;
        }
        while memo_index < scan_end {
            let decoded = decode_code_point(src, memo_index, len);
            let target = transition(&cursor.tables, memo_state, decoded.code_point);
            if target < 0 {
                break;
            }
            memo_index += decoded.width;
            memo_state = target;
            memo_set(cursor.memo, cursor.memo_words, memo_index, memo_state);
        }
    } else {
        cursor.wasted += (scan_end - best_end) as i64;
        if cursor.memo_required < 0 || cursor.memo_words > 0 && cursor.wasted > len as i64 {
            return LEX_STATUS_MEMO_REQUIRED;
        }
    }

    let mut spec = best_spec;
    let mut end = best_end;
    if best_spec < 0 {
        let decoded = decode_code_point(src, start, len);
        spec = -1;
        end = start + decoded.width;
    }
    *token = RawToken {
        spec,
        start,
        end,
        accepting_state: best_state,
        dependency_end,
    };
    cursor.offset = end;
    1
}

#[no_mangle]
pub extern "C" fn lex_incremental(
    src: i32,
    len: i32,
    start: i32,
    minimum_end: i32,
    tokens: i32,
    token_capacity: i32,
    memo: i32,
    memo_capacity: i32,
) -> i32 {
    if start < 0 || start > len || minimum_end < start || minimum_end > len {
        return LEX_STATUS_TOKEN_CAPACITY;
    }
    if token_capacity < len - start {
        return LEX_STATUS_TOKEN_CAPACITY;
    }
    if start >= minimum_end {
        return 0;
    }
    let mut cursor = RawLexerCursor::new_at(start, len, memo, memo_capacity);
    if !cursor.memo_enabled && cursor.memo_required < 0 {
        return LEX_STATUS_MEMO_REQUIRED;
    }
    if !cursor.memo_enabled && cursor.tables.all_accepts_fast && cursor.tables.ascii_i16_ptr > 0 {
        if cursor.tables.state_count > 0 && (cursor.tables.state_count as usize) <= MAX_U8_ASCII_STATES {
            return lex_incremental_fast_ascii_u8(
                &cursor.tables,
                src,
                len,
                start,
                minimum_end,
                tokens,
                cursor.memo_words,
            );
        }
        return lex_incremental_fast_ascii_i16(
            &cursor.tables,
            src,
            len,
            start,
            minimum_end,
            tokens,
            cursor.memo_words,
        );
    }
    let mut count = 0;
    let mut out_ptr = (tokens as u32) as usize;
    let mut token = EMPTY_RAW_TOKEN;
    if cursor.memo_enabled {
        while cursor.offset < minimum_end {
            let status = next_raw_token::<true, true>(&mut cursor, src, len, &mut token);
            if status == 0 {
                return count;
            }
            if status == LEX_STATUS_MEMO_REQUIRED {
                return LEX_STATUS_MEMO_REQUIRED;
            }
            unsafe {
                core::ptr::write_unaligned(out_ptr as *mut i32, token.spec);
                core::ptr::write_unaligned((out_ptr + 4) as *mut i32, token.start);
                core::ptr::write_unaligned((out_ptr + 8) as *mut i32, token.end);
                core::ptr::write_unaligned((out_ptr + 12) as *mut i32, token.accepting_state);
                core::ptr::write_unaligned((out_ptr + 16) as *mut i32, token.dependency_end);
            }
            out_ptr += 20;
            count += 1;
        }
    } else {
        while cursor.offset < minimum_end {
            let status = next_raw_token::<true, false>(&mut cursor, src, len, &mut token);
            if status == 0 {
                return count;
            }
            if status == LEX_STATUS_MEMO_REQUIRED {
                return LEX_STATUS_MEMO_REQUIRED;
            }
            unsafe {
                core::ptr::write_unaligned(out_ptr as *mut i32, token.spec);
                core::ptr::write_unaligned((out_ptr + 4) as *mut i32, token.start);
                core::ptr::write_unaligned((out_ptr + 8) as *mut i32, token.end);
                core::ptr::write_unaligned((out_ptr + 12) as *mut i32, token.accepting_state);
                core::ptr::write_unaligned((out_ptr + 16) as *mut i32, token.dependency_end);
            }
            out_ptr += 20;
            count += 1;
        }
    }
    count
}

struct DecodedCodePoint {
    code_point: i32,
    width: i32,
}

fn decode_code_point(src: i32, index: i32, len: i32) -> DecodedCodePoint {
    let unit = unsafe { load_u16(src + index * 2) };
    let mut code_point = unit;
    let mut width = 1;
    if (0xd800..=0xdbff).contains(&unit) && index + 1 < len {
        let next = unsafe { load_u16(src + (index + 1) * 2) };
        if (0xdc00..=0xdfff).contains(&next) {
            code_point = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x1_0000;
            width = 2;
        }
    }
    DecodedCodePoint {
        code_point: code_point as i32,
        width,
    }
}

// A plan can change between lexer calls; its headers are fixed during a scan.
struct LexerTables {
    plan_base: i32,
    start_state: i32,
    state_count: i32,
    ascii_i16_ptr: i32,
    ascii_i32_ptr: i32,
    fast_specs: i32,
    transition_rows: i32,
    transitions_ptr: i32,
    all_accepts_fast: bool,
}

impl LexerTables {
    fn new() -> LexerTables {
        let base = loaded_plan_base();
        let ascii_enc = header_at(base, PLAN_HEADER_ASCII_TRANSITIONS);
        let mut ascii_i16_ptr = 0;
        let mut ascii_i32_ptr = 0;
        if ascii_enc >= 0 {
            ascii_i32_ptr = base + ascii_enc;
        } else if is_compact_i16_offset(ascii_enc) {
            ascii_i16_ptr = base + compact_i16_offset(ascii_enc);
        }
        let all_accepts_fast = unsafe { PLAN_ALL_ACCEPTS_FAST };
        let fast_specs = if all_accepts_fast {
            core::ptr::addr_of!(RESOLVED_FAST_SPECS) as usize as i32
        } else {
            base + header_at(base, PLAN_HEADER_FAST_SPECS)
        };
        LexerTables {
            plan_base: base,
            start_state: header_at(base, PLAN_HEADER_DFA_START_STATE),
            state_count: header_at(base, PLAN_HEADER_DFA_STATE_COUNT),
            ascii_i16_ptr,
            ascii_i32_ptr,
            fast_specs,
            transition_rows: header_at(base, PLAN_HEADER_TRANSITION_ROWS),
            transitions_ptr: base + header_at(base, PLAN_HEADER_TRANSITIONS),
            all_accepts_fast,
        }
    }
}

#[inline]
fn table_value_at(base: i32, encoded_base: i32, index: i32) -> i32 {
    if is_compact_u16_offset(encoded_base) {
        return unsafe { load_u16_i32(base + compact_u16_offset(encoded_base) + index * 2) };
    }
    if is_compact_i16_offset(encoded_base) {
        return unsafe { load_i16(base + compact_i16_offset(encoded_base) + index * 2) };
    }
    unsafe { load_i32(base + encoded_base + index * 4) }
}

#[inline(always)]
fn transition_csr(tables: &LexerTables, state: i32, code_point: i32) -> i32 {
    let mut index = table_value_at(tables.plan_base, tables.transition_rows, state);
    let end = table_value_at(tables.plan_base, tables.transition_rows, state + 1);
    while index < end {
        let base = tables.transitions_ptr + index * 12;
        let start = unsafe { load_i32(base) };
        let stop = unsafe { load_i32(base + 4) };
        if code_point >= start && code_point <= stop {
            return unsafe { load_i32(base + 8) };
        }
        index += 1;
    }
    -1
}

#[inline(always)]
fn transition(tables: &LexerTables, state: i32, code_point: i32) -> i32 {
    if (state as u32) >= (tables.state_count as u32) {
        return -1;
    }

    // INVARIANT: when the plan carries a dense ASCII transition table it is
    // COMPLETE and AUTHORITATIVE for code points 0..127. Core plan format 7
    // removes ASCII ranges from the CSR rows in that case, so falling through
    // cannot add an answer. Plans above the dense-table size limit carry -1 in
    // this header slot and retain complete CSR rows.
    if (code_point as u32) < 128 {
        if tables.ascii_i16_ptr > 0 {
            let value = unsafe {
                load_i16(tables.ascii_i16_ptr + ((state << 8) + (code_point << 1)))
            };
            if value >= 0 {
                return value;
            }
            return -1;
        }
        if tables.ascii_i32_ptr > 0 {
            let value = unsafe {
                load_i32(tables.ascii_i32_ptr + ((state << 7) + code_point) * 4)
            };
            if value >= 0 {
                return value;
            }
            return -1;
        }
    }

    transition_csr(tables, state, code_point)
}

#[inline(always)]
fn selected_global_spec_tracked(
    tables: &LexerTables,
    src: i32,
    len: i32,
    end: i32,
    accepting_state: i32,
    dependency_end: &mut i32,
) -> i32 {
    // Fast specs are always i32, unlike the compact transition and candidate rows.
    let fast_spec = unsafe { load_i32(tables.fast_specs + accepting_state * 4) };
    if fast_spec >= 0 || tables.all_accepts_fast {
        return fast_spec;
    }
    select_accept_candidate_tracked(src, len, end, accepting_state, dependency_end)
}

#[inline(never)]
fn select_accept_candidate_tracked(
    src: i32,
    len: i32,
    end: i32,
    accepting_state: i32,
    dependency_end: &mut i32,
) -> i32 {
    let rows = header(PLAN_HEADER_ACCEPT_CANDIDATE_ROWS);
    let mut index = table_value(rows, accepting_state);
    let stop = table_value(rows, accepting_state + 1);
    while index < stop {
        let spec = table_value(header(PLAN_HEADER_ACCEPT_CANDIDATES), index);
        if spec_guard_matches_tracked(spec, src, len, end, dependency_end) {
            return spec;
        }
        index += 1;
    }
    -1
}

fn spec_guard_matches_tracked(
    spec: i32,
    src: i32,
    len: i32,
    offset: i32,
    dependency_end: &mut i32,
) -> bool {
    if spec < 0 || spec >= header(PLAN_HEADER_SPEC_COUNT) {
        return false;
    }
    let flags = header_table_value(PLAN_HEADER_SPEC_FLAGS, spec);
    let follow_start = header_table_value(PLAN_HEADER_SPEC_FOLLOW_STARTS, spec);
    let not_follow_start = header_table_value(PLAN_HEADER_SPEC_NOT_FOLLOW_STARTS, spec);
    let spec_word_rows = header(PLAN_HEADER_SPEC_WORD_ROWS);
    let word_start = table_value(spec_word_rows, spec);
    let word_end = table_value(spec_word_rows, spec + 1);
    if src < 0 {
        return flags & (SPEC_FLAG_HAS_FOLLOW | SPEC_FLAG_FOLLOW_EOF) == 0
            && not_follow_start < 0
            && word_start == word_end;
    }
    if flags & SPEC_FLAG_HAS_FOLLOW != 0 || flags & SPEC_FLAG_FOLLOW_EOF != 0 {
        let followed = offset == len && flags & SPEC_FLAG_FOLLOW_EOF != 0
            || guard_dfa_matches_tracked(follow_start, src, len, offset, dependency_end);
        if !followed {
            return false;
        }
    }
    if not_follow_start >= 0
        && guard_dfa_matches_tracked(not_follow_start, src, len, offset, dependency_end)
    {
        return false;
    }
    !excluded_word_matches_tracked(spec, src, len, offset, dependency_end)
}

fn guard_dfa_matches_tracked(
    start: i32,
    src: i32,
    len: i32,
    offset: i32,
    dependency_end: &mut i32,
) -> bool {
    if start < 0 || start >= header(PLAN_HEADER_GUARD_STATE_COUNT) {
        return false;
    }
    let mut state = start;
    if header_table_value(PLAN_HEADER_GUARD_ACCEPTS, state) != 0 {
        return true;
    }
    let mut index = offset;
    while index < len {
        let decoded = decode_code_point(src, index, len);
        *dependency_end = (*dependency_end).max(index + decoded.width);
        state = guard_transition(state, decoded.code_point);
        if state < 0 {
            return false;
        }
        index += decoded.width;
        if header_table_value(PLAN_HEADER_GUARD_ACCEPTS, state) != 0 {
            return true;
        }
    }
    false
}

fn guard_transition(state: i32, code_point: i32) -> i32 {
    if state < 0 || state >= header(PLAN_HEADER_GUARD_STATE_COUNT) {
        return -1;
    }
    let rows = header(PLAN_HEADER_GUARD_TRANSITION_ROWS);
    let mut index = table_value(rows, state);
    let end = table_value(rows, state + 1);
    while index < end {
        let base = plan_addr(header(PLAN_HEADER_GUARD_TRANSITIONS)) + index * 12;
        let start = unsafe { load_i32(base) };
        let stop = unsafe { load_i32(base + 4) };
        if code_point >= start && code_point <= stop {
            return unsafe { load_i32(base + 8) };
        }
        index += 1;
    }
    -1
}

fn excluded_word_matches_tracked(
    spec: i32,
    src: i32,
    len: i32,
    offset: i32,
    dependency_end: &mut i32,
) -> bool {
    let spec_rows = header(PLAN_HEADER_SPEC_WORD_ROWS);
    let mut word = table_value(spec_rows, spec);
    let word_end = table_value(spec_rows, spec + 1);
    while word < word_end {
        let rows = header(PLAN_HEADER_WORD_ROWS);
        let mut character = table_value(rows, word);
        let character_end = table_value(rows, word + 1);
        let mut source_offset = offset;
        let mut matches = true;
        while character < character_end {
            if source_offset >= len {
                matches = false;
                break;
            }
            let decoded = decode_code_point(src, source_offset, len);
            *dependency_end = (*dependency_end).max(source_offset + decoded.width);
            let expected = table_value(header(PLAN_HEADER_WORD_CODE_POINTS), character);
            if decoded.code_point != expected {
                matches = false;
                break;
            }
            source_offset += decoded.width;
            character += 1;
        }
        if matches {
            if source_offset >= len {
                return true;
            }
            let decoded = decode_code_point(src, source_offset, len);
            let next = decoded.code_point;
            *dependency_end = (*dependency_end).max(source_offset + decoded.width);
            if !is_word_code_point(next) {
                return true;
            }
        }
        word += 1;
    }
    false
}

fn is_word_code_point(code_point: i32) -> bool {
    (code_point >= 'A' as i32 && code_point <= 'Z' as i32)
        || (code_point >= 'a' as i32 && code_point <= 'z' as i32)
        || (code_point >= '0' as i32 && code_point <= '9' as i32)
        || code_point == '_' as i32
}

#[inline]
fn token_record_address(token_ptr: i32, index: i32) -> i32 {
    token_ptr + index * TOKEN_RECORD_I32_COUNT * 4
}

#[target_feature(enable = "simd128")]
#[inline]
unsafe fn copy_token_record_simd(src: usize, dst: usize) {
    let value = v128_load(src as *const v128);
    v128_store(dst as *mut v128, value);
}

fn island_plan_is_valid(base: i32, core_length: i32, offset: i32, state_count: i32) -> bool {
    if offset < PLAN_HEADER_BYTES || offset & 3 != 0 {
        return false;
    }
    if offset > core_length - ISLAND_CONFIG_I32_COUNT * 4 {
        return false;
    }
    let address = base + offset;
    let terminal_count = unsafe { load_i32(address + ISLAND_CONFIG_TERMINAL_COUNT * 4) };
    let start_state = unsafe { load_i32(address + ISLAND_CONFIG_START_STATE * 4) };
    let accepting_mask = unsafe { load_i32(address + ISLAND_CONFIG_ACCEPTING_MASK * 4) };
    let boundary_terminal = unsafe { load_i32(address + ISLAND_CONFIG_BOUNDARY_TERMINAL * 4) };
    let root_rule = unsafe { load_i32(address + ISLAND_CONFIG_ROOT_RULE * 4) };
    let region_rule = unsafe { load_i32(address + ISLAND_CONFIG_REGION_RULE * 4) };
    let root_field = unsafe { load_i32(address + ISLAND_CONFIG_ROOT_FIELD * 4) };
    let root_accepts_empty = unsafe { load_i32(address + ISLAND_CONFIG_ROOT_ACCEPTS_EMPTY * 4) };
    if terminal_count < 1
        || start_state != 0
        || accepting_mask < 0
        || accepting_mask & !((1 << state_count) - 1) != 0
        || boundary_terminal < 0
        || boundary_terminal >= terminal_count
        || root_rule < 0
        || region_rule < 0
        || root_field < -1
        || !(0..=1).contains(&root_accepts_empty)
    {
        return false;
    }
    let spec_count = header_at(base, PLAN_HEADER_SPEC_COUNT);
    if spec_count < 0 {
        return false;
    }
    let transition_count = (state_count as i64) * (terminal_count as i64);
    let section_i32_count =
        (ISLAND_CONFIG_I32_COUNT as i64) + (spec_count as i64) + transition_count * 2;
    let section_end = (offset as i64) + section_i32_count * 4;
    if section_end > core_length as i64 {
        return false;
    }
    let mut spec = 0;
    while spec < spec_count {
        let terminal = unsafe { load_i32(address + (ISLAND_CONFIG_I32_COUNT + spec) * 4) };
        if terminal < -1 || terminal >= terminal_count {
            return false;
        }
        spec += 1;
    }
    let transitions = address + (ISLAND_CONFIG_I32_COUNT + spec_count) * 4;
    let fields = transitions + (transition_count as i32) * 4;
    let mut index = 0;
    while index < transition_count as i32 {
        let target = unsafe { load_i32(transitions + index * 4) };
        let field = unsafe { load_i32(fields + index * 4) };
        if target < 0 || target > state_count || field < -1 {
            return false;
        }
        index += 1;
    }
    true
}

struct IslandRuntimePlan {
    address: i32,
    spec_count: i32,
    state_count: i32,
    terminal_count: i32,
    start_state: i32,
    accepting_mask: i32,
    boundary_terminal: i32,
    spec_terminals: i32,
    transitions: i32,
    fields: i32,
}

fn load_island_runtime_plan() -> IslandRuntimePlan {
    let base = loaded_plan_base();
    let address = base + header_at(base, PLAN_HEADER_ISLAND_PLAN);
    let spec_count = header_at(base, PLAN_HEADER_SPEC_COUNT);
    let state_count = header_at(base, PLAN_HEADER_ISLAND_STATE_COUNT);
    let terminal_count = unsafe { load_i32(address + ISLAND_CONFIG_TERMINAL_COUNT * 4) };
    let spec_terminals = address + ISLAND_CONFIG_I32_COUNT * 4;
    let transitions = spec_terminals + spec_count * 4;
    let fields = transitions + terminal_count * state_count * 4;
    // Tape writes may alias arbitrary linear-memory addresses from LLVM's
    // perspective. Keep the loaded plan's immutable configuration in locals
    // so materialization does not reread its header for every token.
    IslandRuntimePlan {
        address,
        spec_count,
        state_count,
        terminal_count,
        start_state: unsafe { load_i32(address + ISLAND_CONFIG_START_STATE * 4) },
        accepting_mask: unsafe { load_i32(address + ISLAND_CONFIG_ACCEPTING_MASK * 4) },
        boundary_terminal: unsafe { load_i32(address + ISLAND_CONFIG_BOUNDARY_TERMINAL * 4) },
        spec_terminals,
        transitions,
        fields,
    }
}

fn initialize_island_result(result: i32) {
    let mut index = 0;
    while index < ISLAND_RESULT_I32_COUNT {
        unsafe { store_i32(result + index * 4, 0) };
        index += 1;
    }
}

fn return_island_failure(status: i32, result: i32, record: i32, state: i32) -> i32 {
    unsafe {
        store_i32(result + ISLAND_RESULT_ERROR_RECORD * 4, record);
        store_i32(result + ISLAND_RESULT_ERROR_STATE * 4, state);
    }
    status
}

fn island_runtime_is_available() -> bool {
    header(PLAN_HEADER_ISLAND_STATE_COUNT) > 0 && header(PLAN_HEADER_ISLAND_PLAN) > 0
}

fn next_structural_record(
    tokens: i32,
    raw_count: i32,
    start: i32,
    plan: &IslandRuntimePlan,
) -> i32 {
    let mut record_index = start;
    while record_index < raw_count {
        let record = token_record_address(tokens, record_index);
        let spec = unsafe { load_i32(record) };
        if spec < 0 || spec >= plan.spec_count {
            return record_index;
        }
        if unsafe { load_i32(plan.spec_terminals + spec * 4) } >= 0 {
            return record_index;
        }
        record_index += 1;
    }
    raw_count
}

#[cold]
#[inline(never)]
fn analyze_island_post_error_tail(
    tokens: i32,
    raw_count: i32,
    mut record_index: i32,
    max_actions: i32,
    mut structural_count: i32,
    mut parse_status: i32,
    mut error_record: i32,
    mut state: i32,
    plan: &IslandRuntimePlan,
    result: i32,
) -> i32 {
    let start_state = plan.start_state;
    let spec_count_u32 = plan.spec_count as u32;
    let terminal_count_u32 = plan.terminal_count as u32;
    let spec_terminals = (plan.spec_terminals as u32) as usize;
    let mut record_ptr = (tokens as u32) as usize + ((record_index as u32 as usize) << 4);
    while record_index < raw_count {
        let spec = unsafe { core::ptr::read_unaligned(record_ptr as *const i32) };
        if (spec as u32) >= spec_count_u32 {
            if spec < 0 {
                return return_island_failure(
                    ISLAND_STATUS_LEXICAL,
                    result,
                    record_index,
                    start_state,
                );
            }
            return ISLAND_STATUS_INVALID;
        }
        let terminal = unsafe {
            core::ptr::read_unaligned((spec_terminals + ((spec as usize) << 2)) as *const i32)
        };
        if terminal >= 0 {
            if (terminal as u32) >= terminal_count_u32 {
                return ISLAND_STATUS_INVALID;
            }
            if structural_count == max_actions {
                parse_status = ISLAND_STATUS_TRACE_LIMIT;
                error_record = record_index;
                state = start_state;
            }
            structural_count += 1;
        }
        record_ptr += 16;
        record_index += 1;
    }
    unsafe {
        store_i32(
            result + ISLAND_RESULT_STRUCTURAL_COUNT * 4,
            structural_count,
        );
    }
    if parse_status == ISLAND_STATUS_INVALID {
        return ISLAND_STATUS_INVALID;
    }
    return_island_failure(parse_status, result, error_record, state)
}

#[cold]
#[inline(never)]
fn ensure_island_fused_table(plan: &IslandRuntimePlan, plan_gen: u32) {
    let state_count = plan.state_count;
    let state_count_u32 = state_count as u32;
    let terminal_count = plan.terminal_count;
    let transitions_ptr = (plan.transitions as u32) as usize;
    let fields_ptr = (plan.fields as u32) as usize;
    let dst = core::ptr::addr_of_mut!(ISLAND_FUSED_TRANS) as *mut i32;
    let mut term = 0;
    while term < terminal_count {
        let mut s = 0;
        while s < state_count {
            let ti = (term * state_count + s) as usize;
            let target =
                unsafe { core::ptr::read_unaligned((transitions_ptr + (ti << 2)) as *const i32) };
            let field =
                unsafe { core::ptr::read_unaligned((fields_ptr + (ti << 2)) as *const i32) };
            let packed_target = if (target as u32) < state_count_u32 {
                target & 0xFF
            } else if target == state_count {
                0xFE
            } else {
                0xFF
            };
            // Encode field + 1 in bits 8..31 (arithmetic right shift recovers field).
            let packed = packed_target | ((field + 1) << 8);
            unsafe {
                *dst.add(((term as usize) << 3) | (s as usize)) = packed;
            }
            s += 1;
        }
        term += 1;
    }
    unsafe {
        ISLAND_FUSED_PLAN_GEN = plan_gen;
    }
}

#[no_mangle]
pub extern "C" fn analyze_island_records(
    tokens: i32,
    raw_count: i32,
    max_actions: i32,
    result: i32,
) -> i32 {
    if result <= 0 {
        return ISLAND_STATUS_INVALID;
    }
    initialize_island_result(result);
    if !island_runtime_is_available() || tokens <= 0 || raw_count < 0 || max_actions < 1 {
        return ISLAND_STATUS_INVALID;
    }
    let plan = load_island_runtime_plan();
    let start_state = plan.start_state;
    let state_count = plan.state_count;
    let state_count_u32 = state_count as u32;
    let spec_count_u32 = plan.spec_count as u32;
    let terminal_count_u32 = plan.terminal_count as u32;
    let boundary_terminal = plan.boundary_terminal;
    let accepting_mask = plan.accepting_mask;
    let spec_terminals = (plan.spec_terminals as u32) as usize;
    let transitions_ptr = (plan.transitions as u32) as usize;
    let fields_ptr = (plan.fields as u32) as usize;
    let use_fused = plan.terminal_count <= MAX_ISLAND_FUSED_TERMINALS as i32 && state_count <= 7;
    if use_fused {
        let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
        if unsafe { ISLAND_FUSED_PLAN_GEN } != plan_gen {
            ensure_island_fused_table(&plan, plan_gen);
        }
    }
    let fused_ptr = core::ptr::addr_of!(ISLAND_FUSED_TRANS) as usize;

    let mut structural_count = 0;
    let mut state = start_state;
    let mut region_count = 0;
    let mut transition_field_count = 0;
    let mut region_token_count = 0;
    let mut record_index = 0;
    let mut record_ptr = (tokens as u32) as usize;

    if use_fused {
        while record_index < raw_count {
            let spec = unsafe { core::ptr::read_unaligned(record_ptr as *const i32) };
            if (spec as u32) >= spec_count_u32 {
                if spec < 0 {
                    return return_island_failure(
                        ISLAND_STATUS_LEXICAL,
                        result,
                        record_index,
                        start_state,
                    );
                }
                return ISLAND_STATUS_INVALID;
            }
            let terminal = unsafe {
                core::ptr::read_unaligned((spec_terminals + ((spec as usize) << 2)) as *const i32)
            };
            if terminal < 0 {
                record_ptr += 16;
                record_index += 1;
                continue;
            }
            if (terminal as u32) >= terminal_count_u32 {
                return ISLAND_STATUS_INVALID;
            }
            if structural_count == max_actions {
                return analyze_island_post_error_tail(
                    tokens,
                    raw_count,
                    record_index + 1,
                    max_actions,
                    structural_count + 1,
                    ISLAND_STATUS_TRACE_LIMIT,
                    record_index,
                    start_state,
                    &plan,
                    result,
                );
            }
            structural_count += 1;

            let packed = unsafe {
                *((fused_ptr + ((((terminal as usize) << 3) | (state as usize)) << 2)) as *const i32)
            };
            let target = packed & 0xFF;
            if target >= 0xFE {
                let status = if target == 0xFE {
                    if state == start_state && region_count > 0 {
                        ISLAND_STATUS_TRAILING
                    } else {
                        ISLAND_STATUS_UNEXPECTED
                    }
                } else {
                    ISLAND_STATUS_INVALID
                };
                return analyze_island_post_error_tail(
                    tokens,
                    raw_count,
                    record_index + 1,
                    max_actions,
                    structural_count,
                    status,
                    record_index,
                    state,
                    &plan,
                    result,
                );
            }
            if (packed >> 8) > 0 {
                transition_field_count += 1;
            }
            state = target;
            region_token_count += 1;
            if terminal == boundary_terminal {
                if accepting_mask & (1 << state) == 0 {
                    let err_rec =
                        next_structural_record(tokens, raw_count, record_index + 1, &plan);
                    return analyze_island_post_error_tail(
                        tokens,
                        raw_count,
                        record_index + 1,
                        max_actions,
                        structural_count,
                        ISLAND_STATUS_UNEXPECTED,
                        err_rec,
                        state,
                        &plan,
                        result,
                    );
                }
                region_count += 1;
                region_token_count = 0;
                state = start_state;
            }
            record_ptr += 16;
            record_index += 1;
        }
    } else {
        while record_index < raw_count {
            let spec = unsafe { core::ptr::read_unaligned(record_ptr as *const i32) };
            if (spec as u32) >= spec_count_u32 {
                if spec < 0 {
                    return return_island_failure(
                        ISLAND_STATUS_LEXICAL,
                        result,
                        record_index,
                        start_state,
                    );
                }
                return ISLAND_STATUS_INVALID;
            }
            let terminal = unsafe {
                core::ptr::read_unaligned((spec_terminals + ((spec as usize) << 2)) as *const i32)
            };
            if terminal < 0 {
                record_ptr += 16;
                record_index += 1;
                continue;
            }
            if (terminal as u32) >= terminal_count_u32 {
                return ISLAND_STATUS_INVALID;
            }
            if structural_count == max_actions {
                return analyze_island_post_error_tail(
                    tokens,
                    raw_count,
                    record_index + 1,
                    max_actions,
                    structural_count + 1,
                    ISLAND_STATUS_TRACE_LIMIT,
                    record_index,
                    start_state,
                    &plan,
                    result,
                );
            }
            structural_count += 1;

            let transition_index = (terminal * state_count + state) as usize;
            let target = unsafe {
                core::ptr::read_unaligned(
                    (transitions_ptr + (transition_index << 2)) as *const i32,
                )
            };
            if (target as u32) >= state_count_u32 {
                let status = if target == state_count {
                    if state == start_state && region_count > 0 {
                        ISLAND_STATUS_TRAILING
                    } else {
                        ISLAND_STATUS_UNEXPECTED
                    }
                } else {
                    ISLAND_STATUS_INVALID
                };
                return analyze_island_post_error_tail(
                    tokens,
                    raw_count,
                    record_index + 1,
                    max_actions,
                    structural_count,
                    status,
                    record_index,
                    state,
                    &plan,
                    result,
                );
            }
            if unsafe {
                core::ptr::read_unaligned((fields_ptr + (transition_index << 2)) as *const i32)
            } >= 0
            {
                transition_field_count += 1;
            }
            state = target;
            region_token_count += 1;
            if terminal == boundary_terminal {
                if accepting_mask & (1 << state) == 0 {
                    let err_rec =
                        next_structural_record(tokens, raw_count, record_index + 1, &plan);
                    return analyze_island_post_error_tail(
                        tokens,
                        raw_count,
                        record_index + 1,
                        max_actions,
                        structural_count,
                        ISLAND_STATUS_UNEXPECTED,
                        err_rec,
                        state,
                        &plan,
                        result,
                    );
                }
                region_count += 1;
                region_token_count = 0;
                state = start_state;
            }
            record_ptr += 16;
            record_index += 1;
        }
    }
    unsafe {
        store_i32(
            result + ISLAND_RESULT_STRUCTURAL_COUNT * 4,
            structural_count,
        );
    }
    if structural_count == 0
        && unsafe { load_i32(plan.address + ISLAND_CONFIG_ROOT_ACCEPTS_EMPTY * 4) } == 0
    {
        return return_island_failure(ISLAND_STATUS_UNEXPECTED, result, raw_count, start_state);
    }
    if region_token_count > 0 {
        return return_island_failure(ISLAND_STATUS_UNEXPECTED, result, raw_count, state);
    }
    unsafe {
        store_i32(
            result + ISLAND_RESULT_FIELD_COUNT * 4,
            transition_field_count,
        );
        store_i32(result + ISLAND_RESULT_ERROR_RECORD * 4, raw_count);
        store_i32(result + ISLAND_RESULT_ERROR_STATE * 4, state);
        store_i32(result + ISLAND_RESULT_REGION_COUNT * 4, region_count);
    }
    ISLAND_STATUS_OK
}

#[inline]
fn cursor_rule_address(rules: i32, index: i32) -> i32 {
    rules + index * CURSOR_RULE_RECORD_I32_COUNT * 4
}

#[inline]
fn cursor_child_address(children: i32, index: i32) -> i32 {
    children + index * CURSOR_CHILD_RECORD_I32_COUNT * 4
}

#[inline]
fn cursor_field_address(fields: i32, index: i32) -> i32 {
    fields + index * CURSOR_FIELD_RECORD_I32_COUNT * 4
}

#[inline]
fn cursor_value_address(values: i32, index: i32) -> i32 {
    values + index * CURSOR_VALUE_RECORD_I32_COUNT * 4
}

struct CursorRuleRecord {
    rule: i32,
    span_start: i32,
    span_end: i32,
    token_start: i32,
    token_end: i32,
    child_start: i32,
    child_count: i32,
    field_start: i32,
    field_count: i32,
}

struct CursorTapeArena {
    rules: i32,
    rule_capacity: i32,
    rule_count: i32,
    children: i32,
    child_capacity: i32,
    child_count: i32,
    fields: i32,
    field_capacity: i32,
    field_count: i32,
    values: i32,
    value_capacity: i32,
    value_count: i32,
}

impl CursorTapeArena {
    #[inline]
    fn store_rule(&self, index: i32, rule: CursorRuleRecord) {
        let record = (cursor_rule_address(self.rules, index) as u32) as usize;
        unsafe {
            let w01 = (rule.rule as u32 as u64) | ((rule.span_start as u32 as u64) << 32);
            let w23 = (rule.span_end as u32 as u64) | ((rule.token_start as u32 as u64) << 32);
            let w45 = (rule.token_end as u32 as u64) | ((rule.child_start as u32 as u64) << 32);
            let w67 = (rule.child_count as u32 as u64) | ((rule.field_start as u32 as u64) << 32);
            core::ptr::write_unaligned(record as *mut u64, w01);
            core::ptr::write_unaligned((record + 8) as *mut u64, w23);
            core::ptr::write_unaligned((record + 16) as *mut u64, w45);
            core::ptr::write_unaligned((record + 24) as *mut u64, w67);
            core::ptr::write_unaligned((record + 32) as *mut i32, rule.field_count);
        }
    }

    #[inline]
    fn append_child(&mut self, previous: i32, reference: i32) -> i32 {
        if self.child_count >= self.child_capacity {
            return -1;
        }
        let node = self.child_count;
        let record = (cursor_child_address(self.children, node) as u32) as usize;
        unsafe {
            let pair = (reference as u32 as u64) | (0xFFFF_FFFF_u64 << 32);
            core::ptr::write_unaligned(record as *mut u64, pair);
            if previous >= 0 {
                store_i32(cursor_child_address(self.children, previous) + 4, node);
            }
        }
        self.child_count = node + 1;
        node
    }

    #[inline]
    fn append_field(&mut self, field: i32, reference: i32) -> bool {
        if self.field_count >= self.field_capacity || self.value_count >= self.value_capacity {
            return false;
        }
        let value_id = self.value_count;
        let value_record = (cursor_value_address(self.values, value_id) as u32) as usize;
        unsafe {
            let vlo = (CURSOR_VALUE_REF as u32 as u64) | ((reference as u32 as u64) << 32);
            core::ptr::write_unaligned(value_record as *mut u64, vlo);
            core::ptr::write_unaligned((value_record + 8) as *mut u64, 0u64);
        }
        let field_record = (cursor_field_address(self.fields, self.field_count) as u32) as usize;
        unsafe {
            let fpair = (field as u32 as u64) | ((value_id as u32 as u64) << 32);
            core::ptr::write_unaligned(field_record as *mut u64, fpair);
        }
        self.field_count += 1;
        self.value_count = value_id + 1;
        true
    }
}

struct RegionCursorRange {
    rule_index: i32,
    record_start: i32,
    record_end: i32,
    child_start: i32,
    child_count: i32,
    field_start: i32,
    field_count: i32,
}

fn finalize_cursor_region(
    tokens: i32,
    tape: &CursorTapeArena,
    region: RegionCursorRange,
    region_rule: i32,
) -> bool {
    if region.record_end <= region.record_start {
        return false;
    }
    let start_record = token_record_address(tokens, region.record_start);
    let end_record = token_record_address(tokens, region.record_end - 1);
    let span_start = unsafe { load_i32(start_record + 4) };
    let span_end = unsafe { load_i32(end_record + 8) };
    tape.store_rule(
        region.rule_index,
        CursorRuleRecord {
            rule: region_rule,
            span_start,
            span_end,
            token_start: region.record_start,
            token_end: region.record_end,
            child_start: region.child_start,
            child_count: region.child_count,
            field_start: region.field_start,
            field_count: region.field_count,
        },
    );
    true
}

#[no_mangle]
pub extern "C" fn materialize_island_records(
    source_length: i32,
    tokens: i32,
    raw_count: i32,
    preserve_trivia: i32,
    rules: i32,
    rule_capacity: i32,
    children: i32,
    child_capacity: i32,
    fields: i32,
    field_capacity: i32,
    values: i32,
    value_capacity: i32,
    result: i32,
) -> i32 {
    if result <= 0 {
        return ISLAND_STATUS_INVALID;
    }
    initialize_island_result(result);
    if !island_runtime_is_available()
        || source_length < 0
        || tokens <= 0
        || raw_count < 0
        || (preserve_trivia != 0 && preserve_trivia != 1)
        || rules <= 0
        || rule_capacity < 1
        || children <= 0
        || child_capacity < 0
        || fields <= 0
        || field_capacity < 0
        || values <= 0
        || value_capacity < 0
    {
        return ISLAND_STATUS_INVALID;
    }
    if preserve_trivia == 1 {
        materialize_island_records_impl::<true>(
            source_length,
            tokens,
            raw_count,
            rules,
            rule_capacity,
            children,
            child_capacity,
            fields,
            field_capacity,
            values,
            value_capacity,
            result,
        )
    } else {
        materialize_island_records_impl::<false>(
            source_length,
            tokens,
            raw_count,
            rules,
            rule_capacity,
            children,
            child_capacity,
            fields,
            field_capacity,
            values,
            value_capacity,
            result,
        )
    }
}

fn materialize_island_records_impl<const PRESERVE_TRIVIA: bool>(
    source_length: i32,
    tokens: i32,
    raw_count: i32,
    rules: i32,
    rule_capacity: i32,
    children: i32,
    child_capacity: i32,
    fields: i32,
    field_capacity: i32,
    values: i32,
    value_capacity: i32,
    result: i32,
) -> i32 {
    let plan = load_island_runtime_plan();
    let start_state = plan.start_state;
    let state_count = plan.state_count;
    let state_count_u32 = state_count as u32;
    let spec_count_u32 = plan.spec_count as u32;
    let boundary_terminal = plan.boundary_terminal;
    let accepting_mask = plan.accepting_mask;
    let spec_terminals = (plan.spec_terminals as u32) as usize;
    let transitions_ptr = (plan.transitions as u32) as usize;
    let fields_plan_ptr = (plan.fields as u32) as usize;
    let root_rule = unsafe { load_i32(plan.address + ISLAND_CONFIG_ROOT_RULE * 4) };
    let region_rule_id = unsafe { load_i32(plan.address + ISLAND_CONFIG_REGION_RULE * 4) };
    let root_field = unsafe { load_i32(plan.address + ISLAND_CONFIG_ROOT_FIELD * 4) };
    let use_fused = plan.terminal_count <= MAX_ISLAND_FUSED_TERMINALS as i32 && state_count <= 7;
    if use_fused {
        let plan_gen = unsafe { SELF_LOOP_PLAN_GEN };
        if unsafe { ISLAND_FUSED_PLAN_GEN } != plan_gen {
            ensure_island_fused_table(&plan, plan_gen);
        }
    }
    let fused_ptr = core::ptr::addr_of!(ISLAND_FUSED_TRANS) as usize;
    let mut state = start_state;
    let mut cursor_token_count = 0;
    let mut tape = CursorTapeArena {
        rules,
        rule_capacity,
        rule_count: 1,
        children,
        child_capacity,
        child_count: 0,
        fields,
        field_capacity,
        field_count: 0,
        values,
        value_capacity,
        value_count: 0,
    };
    let mut region_count = 0;
    let mut region_token_count = 0;
    let mut region_rule = -1;
    let mut region_record_start = 0;
    let mut region_span_start = 0;
    let mut region_child_start = 0;
    let mut region_child_count = 0;
    let mut region_field_start = 0;
    let mut region_field_count = 0;
    let mut previous_region_child = -1;
    let mut pending_region = false;
    let mut root_child_start = -1;
    let mut previous_root_child = -1;
    let mut record_index = 0;
    let mut raw_ptr = (tokens as u32) as usize;
    let mut dst_ptr = raw_ptr;

    while record_index < raw_count {
        let spec = unsafe { core::ptr::read_unaligned(raw_ptr as *const i32) };
        if (spec as u32) >= spec_count_u32 {
            return ISLAND_STATUS_INVALID;
        }
        let terminal = unsafe {
            core::ptr::read_unaligned((spec_terminals + ((spec as usize) << 2)) as *const i32)
        };
        if terminal < 0 {
            raw_ptr += 16;
            record_index += 1;
            continue;
        }
        if PRESERVE_TRIVIA && pending_region {
            if !finalize_cursor_region(
                tokens,
                &tape,
                RegionCursorRange {
                    rule_index: region_rule,
                    record_start: region_record_start,
                    record_end: record_index,
                    child_start: region_child_start,
                    child_count: region_child_count,
                    field_start: region_field_start,
                    field_count: region_field_count,
                },
                region_rule_id,
            ) {
                return ISLAND_STATUS_INVALID;
            }
            pending_region = false;
        }
        if region_token_count == 0 {
            if tape.rule_count >= tape.rule_capacity {
                return ISLAND_STATUS_CAPACITY;
            }
            region_rule = tape.rule_count;
            tape.rule_count += 1;
            if PRESERVE_TRIVIA {
                region_record_start = if region_count == 0 { 0 } else { record_index };
            } else {
                region_record_start = cursor_token_count;
                region_span_start = unsafe { core::ptr::read_unaligned((raw_ptr + 4) as *const i32) };
            }
            region_child_start = tape.child_count;
            region_child_count = 0;
            region_field_start = tape.field_count;
            region_field_count = 0;
            previous_region_child = -1;
        }
        let cursor_token_index = if PRESERVE_TRIVIA {
            record_index
        } else {
            if dst_ptr != raw_ptr {
                unsafe { copy_token_record_simd(raw_ptr, dst_ptr) };
            }
            dst_ptr += 16;
            cursor_token_count
        };
        cursor_token_count += 1;
        let child = tape.append_child(previous_region_child, cursor_token_index * 2 + 1);
        if child < 0 {
            return ISLAND_STATUS_CAPACITY;
        }
        previous_region_child = child;
        region_child_count += 1;
        let target: i32;
        let field: i32;
        if use_fused {
            let packed = unsafe {
                *((fused_ptr + ((((terminal as usize) << 3) | (state as usize)) << 2))
                    as *const i32)
            };
            target = packed & 0xFF;
            if target >= 0xFE {
                return ISLAND_STATUS_INVALID;
            }
            field = (packed >> 8) - 1;
        } else {
            let transition_index = (terminal * state_count + state) as usize;
            target = unsafe {
                core::ptr::read_unaligned(
                    (transitions_ptr + (transition_index << 2)) as *const i32,
                )
            };
            if (target as u32) >= state_count_u32 {
                return ISLAND_STATUS_INVALID;
            }
            field = unsafe {
                core::ptr::read_unaligned(
                    (fields_plan_ptr + (transition_index << 2)) as *const i32,
                )
            };
        }
        if field >= 0 {
            if !tape.append_field(field, cursor_token_index * 2 + 1) {
                return ISLAND_STATUS_CAPACITY;
            }
            region_field_count += 1;
        }
        state = target;
        region_token_count += 1;
        if terminal == boundary_terminal {
            if accepting_mask & (1 << state) == 0 {
                return ISLAND_STATUS_INVALID;
            }
            let root_child = tape.append_child(previous_root_child, region_rule * 2);
            if root_child < 0 {
                return ISLAND_STATUS_CAPACITY;
            }
            if root_child_start < 0 {
                root_child_start = root_child;
            }
            previous_root_child = root_child;
            region_count += 1;
            region_token_count = 0;
            state = start_state;
            if PRESERVE_TRIVIA {
                pending_region = true;
            } else {
                let region_span_end =
                    unsafe { core::ptr::read_unaligned((raw_ptr + 8) as *const i32) };
                tape.store_rule(
                    region_rule,
                    CursorRuleRecord {
                        rule: region_rule_id,
                        span_start: region_span_start,
                        span_end: region_span_end,
                        token_start: region_record_start,
                        token_end: cursor_token_count,
                        child_start: region_child_start,
                        child_count: region_child_count,
                        field_start: region_field_start,
                        field_count: region_field_count,
                    },
                );
            }
        }
        raw_ptr += 16;
        record_index += 1;
    }
    if PRESERVE_TRIVIA && pending_region {
        if !finalize_cursor_region(
            tokens,
            &tape,
            RegionCursorRange {
                rule_index: region_rule,
                record_start: region_record_start,
                record_end: raw_count,
                child_start: region_child_start,
                child_count: region_child_count,
                field_start: region_field_start,
                field_count: region_field_count,
            },
            region_rule_id,
        ) {
            return ISLAND_STATUS_INVALID;
        }
    }
    if region_token_count != 0 || tape.rule_count != region_count + 1 {
        return ISLAND_STATUS_INVALID;
    }
    if PRESERVE_TRIVIA {
        cursor_token_count = raw_count;
    }
    let root_field_start = tape.field_count;
    if root_field >= 0 {
        let mut region = 0;
        while region < region_count {
            if !tape.append_field(root_field, (region + 1) * 2) {
                return ISLAND_STATUS_CAPACITY;
            }
            region += 1;
        }
    }
    let mut root_field_count = 0;
    if root_field >= 0 {
        root_field_count = region_count;
    }
    if root_child_start < 0 {
        root_child_start = 0;
    }
    tape.store_rule(
        0,
        CursorRuleRecord {
            rule: root_rule,
            span_start: 0,
            span_end: source_length,
            token_start: 0,
            token_end: cursor_token_count,
            child_start: root_child_start,
            child_count: region_count,
            field_start: root_field_start,
            field_count: root_field_count,
        },
    );
    unsafe {
        store_i32(result + ISLAND_RESULT_TOKEN_COUNT * 4, cursor_token_count);
        store_i32(result + ISLAND_RESULT_RULE_COUNT * 4, tape.rule_count);
        store_i32(result + ISLAND_RESULT_CHILD_COUNT * 4, tape.child_count);
        store_i32(result + ISLAND_RESULT_FIELD_COUNT * 4, tape.field_count);
        store_i32(result + ISLAND_RESULT_VALUE_COUNT * 4, tape.value_count);
        store_i32(result + ISLAND_RESULT_ROOT_REF * 4, 0);
        store_i32(result + ISLAND_RESULT_ERROR_RECORD * 4, raw_count);
        store_i32(result + ISLAND_RESULT_ERROR_STATE * 4, state);
        store_i32(
            result + ISLAND_RESULT_STRUCTURAL_COUNT * 4,
            cursor_token_count,
        );
        store_i32(result + ISLAND_RESULT_REGION_COUNT * 4, region_count);
    }
    ISLAND_STATUS_OK
}

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    loop {}
}
