import { Type } from "typebox";

/** Whole numbers the Rust client decodes as unsigned integers: a fractional, negative or larger value fails the frame. */
export const U16_MAX = 65535;
export const U32_MAX = 4294967295;
export const U64_MAX = Number.MAX_SAFE_INTEGER;
export const u16 = (minimum = 0) => Type.Integer({ minimum, maximum: U16_MAX });
export const u32 = (minimum = 0) => Type.Integer({ minimum, maximum: U32_MAX });
export const u64 = (minimum = 0) => Type.Integer({ minimum, maximum: U64_MAX });
