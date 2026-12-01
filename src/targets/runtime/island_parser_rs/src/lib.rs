#![no_std]

use core::arch::wasm32::{
    i8x16_swizzle, u16x8_ge, u16x8_splat, u8x16, u8x16_extract_lane, v128, v128_any_true, v128_load,
};
use core::panic::PanicInfo;

const MAX_SIMD_STATES: i32 = 7;
const STATUS_INVALID_PLAN: i32 = -1;
const STATUS_INVALID_TERMINAL: i32 = -2;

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

#[inline(never)]
fn validate_island_simd_paired(
    mut tok_ptr: usize,
    token_count: i32,
    trans_base: usize,
    terminal_count: i32,
    state_count: i32,
    accepting_mask: i32,
) -> i32 {
    let mut summary = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7);
    let limit = u16x8_splat(terminal_count as u16);
    let mut pairs = core::mem::MaybeUninit::<[v128; 64]>::uninit();
    let pairs_base = pairs.as_mut_ptr() as usize;
    let mut a = 0usize;
    let t_count = terminal_count as usize;
    while a < t_count {
        let ta = unsafe { v128_load((trans_base + (a << 4)) as *const v128) };
        let mut b = 0usize;
        while b < t_count {
            let tb = unsafe { v128_load((trans_base + (b << 4)) as *const v128) };
            unsafe {
                core::arch::wasm32::v128_store(
                    (pairs_base + (((a << 3) | b) << 4)) as *mut v128,
                    i8x16_swizzle(tb, ta),
                );
            }
            b += 1;
        }
        a += 1;
    }

    let mut index = 0;
    while index + 16 <= token_count {
        let b0 = unsafe { v128_load(tok_ptr as *const v128) };
        let b1 = unsafe { v128_load((tok_ptr + 16) as *const v128) };
        let oob = core::arch::wasm32::v128_or(u16x8_ge(b0, limit), u16x8_ge(b1, limit));
        if v128_any_true(oob) {
            return STATUS_INVALID_TERMINAL;
        }
        let w0 = unsafe { core::ptr::read_unaligned(tok_ptr as *const u32) as usize };
        let w1 = unsafe { core::ptr::read_unaligned((tok_ptr + 4) as *const u32) as usize };
        let w2 = unsafe { core::ptr::read_unaligned((tok_ptr + 8) as *const u32) as usize };
        let w3 = unsafe { core::ptr::read_unaligned((tok_ptr + 12) as *const u32) as usize };
        let w4 = unsafe { core::ptr::read_unaligned((tok_ptr + 16) as *const u32) as usize };
        let w5 = unsafe { core::ptr::read_unaligned((tok_ptr + 20) as *const u32) as usize };
        let w6 = unsafe { core::ptr::read_unaligned((tok_ptr + 24) as *const u32) as usize };
        let w7 = unsafe { core::ptr::read_unaligned((tok_ptr + 28) as *const u32) as usize };

        let p0 = unsafe {
            v128_load((pairs_base + ((((w0 & 0xFFFF) << 3) | (w0 >> 16)) << 4)) as *const v128)
        };
        let p1 = unsafe {
            v128_load((pairs_base + ((((w1 & 0xFFFF) << 3) | (w1 >> 16)) << 4)) as *const v128)
        };
        let p2 = unsafe {
            v128_load((pairs_base + ((((w2 & 0xFFFF) << 3) | (w2 >> 16)) << 4)) as *const v128)
        };
        let p3 = unsafe {
            v128_load((pairs_base + ((((w3 & 0xFFFF) << 3) | (w3 >> 16)) << 4)) as *const v128)
        };
        let p4 = unsafe {
            v128_load((pairs_base + ((((w4 & 0xFFFF) << 3) | (w4 >> 16)) << 4)) as *const v128)
        };
        let p5 = unsafe {
            v128_load((pairs_base + ((((w5 & 0xFFFF) << 3) | (w5 >> 16)) << 4)) as *const v128)
        };
        let p6 = unsafe {
            v128_load((pairs_base + ((((w6 & 0xFFFF) << 3) | (w6 >> 16)) << 4)) as *const v128)
        };
        let p7 = unsafe {
            v128_load((pairs_base + ((((w7 & 0xFFFF) << 3) | (w7 >> 16)) << 4)) as *const v128)
        };

        let q0 = i8x16_swizzle(p1, p0);
        let q1 = i8x16_swizzle(p3, p2);
        let q2 = i8x16_swizzle(p5, p4);
        let q3 = i8x16_swizzle(p7, p6);

        let r0 = i8x16_swizzle(q1, q0);
        let r1 = i8x16_swizzle(q3, q2);
        let all = i8x16_swizzle(r1, r0);
        summary = i8x16_swizzle(all, summary);

        tok_ptr += 32;
        index += 16;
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

    if terminal_count <= 8 && token_count >= 256 {
        return validate_island_simd_paired(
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
