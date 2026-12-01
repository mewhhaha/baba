#![no_std]

use core::arch::wasm32::{
    i8x16_swizzle, u16x8_ge, u16x8_splat, u8x16, u8x16_extract_lane, v128, v128_any_true,
    v128_load, v128_or, v128_store, v128_xor,
};
use core::panic::PanicInfo;

const MAX_SIMD_STATES: i32 = 7;
const STATUS_INVALID_PLAN: i32 = -1;
const STATUS_INVALID_TERMINAL: i32 = -2;

#[repr(align(16))]
struct AlignedLut512([[u8; 16]; 512]);

#[repr(align(16))]
struct AlignedRaw8([[u8; 16]; 8]);

// Content-verified .bss caches (zero bytes in the .wasm binary).
static mut CACHED_LUT: AlignedLut512 = AlignedLut512([[0; 16]; 512]);
static mut CACHED_RAW: AlignedRaw8 = AlignedRaw8([[0; 16]; 8]);
static mut CACHED_TERMINAL_COUNT: i32 = 0;
static mut CACHED_KIND: u8 = 0; // 0 = empty, 3 = triple (<=8), 4 = quad (<=4)

extern "C" {
    static __heap_base: u8;
}

#[panic_handler]
fn panic(_panic: &PanicInfo) -> ! {
    loop {}
}

#[no_mangle]
pub extern "C" fn buffer_base() -> i32 {
    unsafe { (&__heap_base as *const u8 as usize) as i32 }
}

#[inline]
fn plan_is_valid(
    token_count: i32,
    terminal_count: i32,
    state_count: i32,
    start_state: i32,
) -> bool {
    token_count >= 0
        && terminal_count > 0
        && state_count > 0
        && state_count <= MAX_SIMD_STATES
        && start_state == 0
}

#[inline]
unsafe fn load_token(tokens: i32, index: i32) -> i32 {
    core::ptr::read_unaligned((tokens + index * 2) as usize as *const u16) as i32
}

#[inline]
fn acceptance_status(state: i32, accepting_mask: i32) -> i32 {
    (accepting_mask >> state) & 1
}

#[no_mangle]
pub extern "C" fn validate_island_scalar(
    tokens: i32,
    token_count: i32,
    transitions: i32,
    terminal_count: i32,
    state_count: i32,
    start_state: i32,
    accepting_mask: i32,
) -> i32 {
    if !plan_is_valid(token_count, terminal_count, state_count, start_state) {
        return STATUS_INVALID_PLAN;
    }

    let failure_state = state_count;
    let mut state = start_state;
    let mut index = 0;
    while index + 4 <= token_count {
        let terminal0 = unsafe { load_token(tokens, index) };
        let terminal1 = unsafe { load_token(tokens, index + 1) };
        let terminal2 = unsafe { load_token(tokens, index + 2) };
        let terminal3 = unsafe { load_token(tokens, index + 3) };
        if terminal0 >= terminal_count
            || terminal1 >= terminal_count
            || terminal2 >= terminal_count
            || terminal3 >= terminal_count
        {
            return STATUS_INVALID_TERMINAL;
        }
        state = unsafe {
            core::ptr::read_unaligned((transitions + terminal0 * 16 + state) as usize as *const u8)
                as i32
        };
        state = unsafe {
            core::ptr::read_unaligned((transitions + terminal1 * 16 + state) as usize as *const u8)
                as i32
        };
        state = unsafe {
            core::ptr::read_unaligned((transitions + terminal2 * 16 + state) as usize as *const u8)
                as i32
        };
        state = unsafe {
            core::ptr::read_unaligned((transitions + terminal3 * 16 + state) as usize as *const u8)
                as i32
        };
        index += 4;
    }
    while index < token_count {
        let terminal = unsafe { load_token(tokens, index) };
        if terminal >= terminal_count {
            return STATUS_INVALID_TERMINAL;
        }
        let address = transitions + terminal * 16 + state;
        state = unsafe { core::ptr::read_unaligned(address as usize as *const u8) as i32 };
        index += 1;
    }

    if state == failure_state {
        return 0;
    }
    acceptance_status(state, accepting_mask)
}

#[inline]
unsafe fn cache_matches(trans_base: usize, terminal_count: i32, kind: u8) -> bool {
    if CACHED_TERMINAL_COUNT != terminal_count || CACHED_KIND != kind {
        return false;
    }
    let raw_base = core::ptr::addr_of!(CACHED_RAW.0) as usize;
    let mut diff = v128_xor(
        v128_load(trans_base as *const v128),
        v128_load(raw_base as *const v128),
    );
    let mut i = 1usize;
    let t_count = terminal_count as usize;
    while i < t_count {
        diff = v128_or(
            diff,
            v128_xor(
                v128_load((trans_base + (i << 4)) as *const v128),
                v128_load((raw_base + (i << 4)) as *const v128),
            ),
        );
        i += 1;
    }
    !v128_any_true(diff)
}

#[cold]
#[inline(never)]
unsafe fn rebuild_quad_lut(trans_base: usize, terminal_count: i32) {
    let raw_base = core::ptr::addr_of_mut!(CACHED_RAW.0) as usize;
    let lut_base = core::ptr::addr_of_mut!(CACHED_LUT.0) as usize;
    let t_count = terminal_count as usize;
    let mut i = 0usize;
    while i < t_count {
        let row = v128_load((trans_base + (i << 4)) as *const v128);
        v128_store((raw_base + (i << 4)) as *mut v128, row);
        i += 1;
    }
    // Build 16 pair compositions on stack, then compose into 4^4 quad entries.
    let mut pairs = core::mem::MaybeUninit::<[v128; 16]>::uninit();
    let pairs_ptr = pairs.as_mut_ptr() as *mut v128;
    let mut a = 0usize;
    while a < t_count {
        let ta = v128_load((raw_base + (a << 4)) as *const v128);
        let mut b = 0usize;
        while b < t_count {
            let tb = v128_load((raw_base + (b << 4)) as *const v128);
            *pairs_ptr.add(a | (b << 2)) = i8x16_swizzle(tb, ta);
            b += 1;
        }
        a += 1;
    }
    // Entry index = a | (b << 2) | (c << 4) | (d << 6) applies a -> b -> c -> d.
    let mut ab = 0usize;
    while ab < 16 {
        if (ab & 3) < t_count && (ab >> 2) < t_count {
            let pab = *pairs_ptr.add(ab);
            let mut cd = 0usize;
            while cd < 16 {
                if (cd & 3) < t_count && (cd >> 2) < t_count {
                    let pcd = *pairs_ptr.add(cd);
                    let idx = ab | (cd << 4);
                    v128_store(
                        (lut_base + (idx << 4)) as *mut v128,
                        i8x16_swizzle(pcd, pab),
                    );
                }
                cd += 1;
            }
        }
        ab += 1;
    }
    CACHED_TERMINAL_COUNT = terminal_count;
    CACHED_KIND = 4;
}

#[cold]
#[inline(never)]
unsafe fn rebuild_triple_lut(trans_base: usize, terminal_count: i32) {
    let raw_base = core::ptr::addr_of_mut!(CACHED_RAW.0) as usize;
    let lut_base = core::ptr::addr_of_mut!(CACHED_LUT.0) as usize;
    let t_count = terminal_count as usize;
    let mut i = 0usize;
    while i < t_count {
        let row = v128_load((trans_base + (i << 4)) as *const v128);
        v128_store((raw_base + (i << 4)) as *mut v128, row);
        i += 1;
    }
    // Entry index = a | (b << 3) | (c << 6) applies a -> b -> c.
    let mut a = 0usize;
    while a < t_count {
        let ta = v128_load((raw_base + (a << 4)) as *const v128);
        let mut b = 0usize;
        while b < t_count {
            let tb = v128_load((raw_base + (b << 4)) as *const v128);
            let pab = i8x16_swizzle(tb, ta);
            let ab = a | (b << 3);
            let mut c = 0usize;
            while c < t_count {
                let tc = v128_load((raw_base + (c << 4)) as *const v128);
                let idx = ab | (c << 6);
                v128_store(
                    (lut_base + (idx << 4)) as *mut v128,
                    i8x16_swizzle(tc, pab),
                );
                c += 1;
            }
            b += 1;
        }
        a += 1;
    }
    CACHED_TERMINAL_COUNT = terminal_count;
    CACHED_KIND = 3;
}

#[inline(always)]
fn triple_byte_offset(q: u64) -> usize {
    // Packs three 3-bit u16 lanes (a, b, c) at bits 0, 16, 32 into
    // ((a | (b << 3) | (c << 6)) << 4) with 7 bits of zero guard.
    (((q & 0x0000_FFFF_FFFF_FFFF_u64).wrapping_mul(0x0001_0008_0040_0000_u64) >> 44) as usize)
        & 0x1FF0
}

#[inline(always)]
fn quad_byte_offset(q: u64) -> usize {
    // Packs four 2-bit u16 lanes (a, b, c, d) at bits 0, 16, 32, 48 into
    // ((a | (b << 2) | (c << 4) | (d << 6)) << 4) with 8 bits of zero guard.
    ((q.wrapping_mul(0x0001_0004_0010_0040_u64) >> 44) as usize) & 0xFF0
}

#[inline(never)]
fn validate_island_simd_quad(
    mut tok_ptr: usize,
    token_count: i32,
    trans_base: usize,
    terminal_count: i32,
    state_count: i32,
    accepting_mask: i32,
) -> i32 {
    unsafe {
        if !cache_matches(trans_base, terminal_count, 4) {
            rebuild_quad_lut(trans_base, terminal_count);
        }
    }
    let lut_base = unsafe { core::ptr::addr_of!(CACHED_LUT.0) as usize };
    let mut summary = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7);
    let limit = u16x8_splat(terminal_count as u16);

    let mut index = 0;
    while index + 32 <= token_count {
        let b0 = unsafe { v128_load(tok_ptr as *const v128) };
        let b1 = unsafe { v128_load((tok_ptr + 16) as *const v128) };
        let b2 = unsafe { v128_load((tok_ptr + 32) as *const v128) };
        let b3 = unsafe { v128_load((tok_ptr + 48) as *const v128) };
        let oob = v128_or(
            v128_or(u16x8_ge(b0, limit), u16x8_ge(b1, limit)),
            v128_or(u16x8_ge(b2, limit), u16x8_ge(b3, limit)),
        );
        if v128_any_true(oob) {
            return STATUS_INVALID_TERMINAL;
        }
        let q0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u64) };
        let q1 = unsafe { core::ptr::read_unaligned((tok_ptr + 8) as *const u64) };
        let q2 = unsafe { core::ptr::read_unaligned((tok_ptr + 16) as *const u64) };
        let q3 = unsafe { core::ptr::read_unaligned((tok_ptr + 24) as *const u64) };
        let q4 = unsafe { core::ptr::read_unaligned((tok_ptr + 32) as *const u64) };
        let q5 = unsafe { core::ptr::read_unaligned((tok_ptr + 40) as *const u64) };
        let q6 = unsafe { core::ptr::read_unaligned((tok_ptr + 48) as *const u64) };
        let q7 = unsafe { core::ptr::read_unaligned((tok_ptr + 56) as *const u64) };

        let p0 = unsafe { v128_load((lut_base + quad_byte_offset(q0)) as *const v128) };
        let p1 = unsafe { v128_load((lut_base + quad_byte_offset(q1)) as *const v128) };
        let p2 = unsafe { v128_load((lut_base + quad_byte_offset(q2)) as *const v128) };
        let p3 = unsafe { v128_load((lut_base + quad_byte_offset(q3)) as *const v128) };
        let p4 = unsafe { v128_load((lut_base + quad_byte_offset(q4)) as *const v128) };
        let p5 = unsafe { v128_load((lut_base + quad_byte_offset(q5)) as *const v128) };
        let p6 = unsafe { v128_load((lut_base + quad_byte_offset(q6)) as *const v128) };
        let p7 = unsafe { v128_load((lut_base + quad_byte_offset(q7)) as *const v128) };

        let c0 = i8x16_swizzle(p1, p0);
        let c1 = i8x16_swizzle(p3, p2);
        let c2 = i8x16_swizzle(p5, p4);
        let c3 = i8x16_swizzle(p7, p6);

        let r0 = i8x16_swizzle(c1, c0);
        let r1 = i8x16_swizzle(c3, c2);
        let all = i8x16_swizzle(r1, r0);
        summary = i8x16_swizzle(all, summary);

        tok_ptr += 64;
        index += 32;
    }

    while index + 8 <= token_count {
        let b0 = unsafe { v128_load(tok_ptr as *const v128) };
        if v128_any_true(u16x8_ge(b0, limit)) {
            return STATUS_INVALID_TERMINAL;
        }
        let q0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u64) };
        let q1 = unsafe { core::ptr::read_unaligned((tok_ptr + 8) as *const u64) };
        let p0 = unsafe { v128_load((lut_base + quad_byte_offset(q0)) as *const v128) };
        let p1 = unsafe { v128_load((lut_base + quad_byte_offset(q1)) as *const v128) };
        summary = i8x16_swizzle(i8x16_swizzle(p1, p0), summary);
        tok_ptr += 16;
        index += 8;
    }

    while index + 4 <= token_count {
        let q0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u64) };
        let t0 = (q0 & 0xFFFF) as i32;
        let t1 = ((q0 >> 16) & 0xFFFF) as i32;
        let t2 = ((q0 >> 32) & 0xFFFF) as i32;
        let t3 = (q0 >> 48) as i32;
        if t0 >= terminal_count
            || t1 >= terminal_count
            || t2 >= terminal_count
            || t3 >= terminal_count
        {
            return STATUS_INVALID_TERMINAL;
        }
        let p0 = unsafe { v128_load((lut_base + quad_byte_offset(q0)) as *const v128) };
        summary = i8x16_swizzle(p0, summary);
        tok_ptr += 8;
        index += 4;
    }

    while index < token_count {
        let terminal = unsafe { core::ptr::read_unaligned(tok_ptr as *const u16) as i32 };
        if terminal >= terminal_count {
            return STATUS_INVALID_TERMINAL;
        }
        let transition =
            unsafe { v128_load((trans_base + ((terminal as usize) << 4)) as *const v128) };
        summary = i8x16_swizzle(transition, summary);
        tok_ptr += 2;
        index += 1;
    }

    let state = u8x16_extract_lane::<0>(summary) as i32;
    if state == state_count {
        return 0;
    }
    acceptance_status(state, accepting_mask)
}

#[inline(never)]
fn validate_island_simd_triple(
    mut tok_ptr: usize,
    token_count: i32,
    trans_base: usize,
    terminal_count: i32,
    state_count: i32,
    accepting_mask: i32,
) -> i32 {
    unsafe {
        if !cache_matches(trans_base, terminal_count, 3) {
            rebuild_triple_lut(trans_base, terminal_count);
        }
    }
    let lut_base = unsafe { core::ptr::addr_of!(CACHED_LUT.0) as usize };
    let mut summary = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7);
    let limit = u16x8_splat(terminal_count as u16);

    let mut index = 0;
    // Require 1 extra token of headroom so the last u64 read at +42 stays in bounds.
    while index + 25 <= token_count {
        let b0 = unsafe { v128_load(tok_ptr as *const v128) };
        let b1 = unsafe { v128_load((tok_ptr + 16) as *const v128) };
        let b2 = unsafe { v128_load((tok_ptr + 32) as *const v128) };
        let oob = v128_or(
            v128_or(u16x8_ge(b0, limit), u16x8_ge(b1, limit)),
            u16x8_ge(b2, limit),
        );
        if v128_any_true(oob) {
            return STATUS_INVALID_TERMINAL;
        }
        let q0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u64) };
        let q1 = unsafe { core::ptr::read_unaligned((tok_ptr + 6) as *const u64) };
        let q2 = unsafe { core::ptr::read_unaligned((tok_ptr + 12) as *const u64) };
        let q3 = unsafe { core::ptr::read_unaligned((tok_ptr + 18) as *const u64) };
        let q4 = unsafe { core::ptr::read_unaligned((tok_ptr + 24) as *const u64) };
        let q5 = unsafe { core::ptr::read_unaligned((tok_ptr + 30) as *const u64) };
        let q6 = unsafe { core::ptr::read_unaligned((tok_ptr + 36) as *const u64) };
        let q7 = unsafe { core::ptr::read_unaligned((tok_ptr + 42) as *const u64) };

        let p0 = unsafe { v128_load((lut_base + triple_byte_offset(q0)) as *const v128) };
        let p1 = unsafe { v128_load((lut_base + triple_byte_offset(q1)) as *const v128) };
        let p2 = unsafe { v128_load((lut_base + triple_byte_offset(q2)) as *const v128) };
        let p3 = unsafe { v128_load((lut_base + triple_byte_offset(q3)) as *const v128) };
        let p4 = unsafe { v128_load((lut_base + triple_byte_offset(q4)) as *const v128) };
        let p5 = unsafe { v128_load((lut_base + triple_byte_offset(q5)) as *const v128) };
        let p6 = unsafe { v128_load((lut_base + triple_byte_offset(q6)) as *const v128) };
        let p7 = unsafe { v128_load((lut_base + triple_byte_offset(q7)) as *const v128) };

        let c0 = i8x16_swizzle(p1, p0);
        let c1 = i8x16_swizzle(p3, p2);
        let c2 = i8x16_swizzle(p5, p4);
        let c3 = i8x16_swizzle(p7, p6);

        let r0 = i8x16_swizzle(c1, c0);
        let r1 = i8x16_swizzle(c3, c2);
        let all = i8x16_swizzle(r1, r0);
        summary = i8x16_swizzle(all, summary);

        tok_ptr += 48;
        index += 24;
    }

    while index + 4 <= token_count {
        let q0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u64) };
        let t0 = (q0 & 0xFFFF) as i32;
        let t1 = ((q0 >> 16) & 0xFFFF) as i32;
        let t2 = ((q0 >> 32) & 0xFFFF) as i32;
        if t0 >= terminal_count || t1 >= terminal_count || t2 >= terminal_count {
            return STATUS_INVALID_TERMINAL;
        }
        let p0 = unsafe { v128_load((lut_base + triple_byte_offset(q0)) as *const v128) };
        summary = i8x16_swizzle(p0, summary);
        tok_ptr += 6;
        index += 3;
    }

    while index < token_count {
        let terminal = unsafe { core::ptr::read_unaligned(tok_ptr as *const u16) as i32 };
        if terminal >= terminal_count {
            return STATUS_INVALID_TERMINAL;
        }
        let transition =
            unsafe { v128_load((trans_base + ((terminal as usize) << 4)) as *const v128) };
        summary = i8x16_swizzle(transition, summary);
        tok_ptr += 2;
        index += 1;
    }

    let state = u8x16_extract_lane::<0>(summary) as i32;
    if state == state_count {
        return 0;
    }
    acceptance_status(state, accepting_mask)
}

#[no_mangle]
pub extern "C" fn validate_island_simd(
    tokens: i32,
    token_count: i32,
    transitions: i32,
    terminal_count: i32,
    state_count: i32,
    start_state: i32,
    accepting_mask: i32,
) -> i32 {
    if !plan_is_valid(token_count, terminal_count, state_count, start_state) {
        return STATUS_INVALID_PLAN;
    }

    let trans_base = (transitions as u32) as usize;
    let mut tok_ptr = (tokens as u32) as usize;

    if terminal_count <= 4 && token_count >= 16 {
        return validate_island_simd_quad(
            tok_ptr,
            token_count,
            trans_base,
            terminal_count,
            state_count,
            accepting_mask,
        );
    }

    if terminal_count <= 8 && token_count >= 16 {
        return validate_island_simd_triple(
            tok_ptr,
            token_count,
            trans_base,
            terminal_count,
            state_count,
            accepting_mask,
        );
    }

    // Lane n tracks the result for entry state n; the sentinel lane absorbs failures.
    let mut summary = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7);
    let mut index = 0;

    let check_bounds = terminal_count <= 65_535;
    let limit = u16x8_splat(terminal_count as u16);

    while index + 8 <= token_count {
        let block = unsafe { v128_load(tok_ptr as *const v128) };
        if check_bounds && v128_any_true(u16x8_ge(block, limit)) {
            return STATUS_INVALID_TERMINAL;
        }
        let w0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u32) as usize };
        let w1 = unsafe { core::ptr::read_unaligned((tok_ptr + 4) as *const u32) as usize };
        let w2 = unsafe { core::ptr::read_unaligned((tok_ptr + 8) as *const u32) as usize };
        let w3 = unsafe { core::ptr::read_unaligned((tok_ptr + 12) as *const u32) as usize };

        let t0 = unsafe { v128_load((trans_base + ((w0 & 0xFFFF) << 4)) as *const v128) };
        let t1 = unsafe { v128_load((trans_base + ((w0 >> 16) << 4)) as *const v128) };
        let t2 = unsafe { v128_load((trans_base + ((w1 & 0xFFFF) << 4)) as *const v128) };
        let t3 = unsafe { v128_load((trans_base + ((w1 >> 16) << 4)) as *const v128) };
        let t4 = unsafe { v128_load((trans_base + ((w2 & 0xFFFF) << 4)) as *const v128) };
        let t5 = unsafe { v128_load((trans_base + ((w2 >> 16) << 4)) as *const v128) };
        let t6 = unsafe { v128_load((trans_base + ((w3 & 0xFFFF) << 4)) as *const v128) };
        let t7 = unsafe { v128_load((trans_base + ((w3 >> 16) << 4)) as *const v128) };

        let p01 = i8x16_swizzle(t1, t0);
        let p23 = i8x16_swizzle(t3, t2);
        let p45 = i8x16_swizzle(t5, t4);
        let p67 = i8x16_swizzle(t7, t6);

        let p03 = i8x16_swizzle(p23, p01);
        let p47 = i8x16_swizzle(p67, p45);

        let p07 = i8x16_swizzle(p47, p03);
        summary = i8x16_swizzle(p07, summary);

        tok_ptr += 16;
        index += 8;
    }

    while index < token_count {
        let terminal = unsafe { core::ptr::read_unaligned(tok_ptr as *const u16) as i32 };
        if terminal >= terminal_count {
            return STATUS_INVALID_TERMINAL;
        }
        let transition =
            unsafe { v128_load((trans_base + ((terminal as usize) << 4)) as *const v128) };
        summary = i8x16_swizzle(transition, summary);
        tok_ptr += 2;
        index += 1;
    }

    let state = u8x16_extract_lane::<0>(summary) as i32;
    if state == state_count {
        return 0;
    }
    acceptance_status(state, accepting_mask)
}
