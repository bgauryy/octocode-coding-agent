//! OKLab / OKLCH / OKHSL colour math: theme values `oklch(L C H)` and `okhsl(H S L)`, perceptual mixing, the
//! 256-palette model and the nearest-colour maps used by colour-mode degradation.
//!
//! Ports `packages/tui/src/oklab.ts` (Bjorn Ottosson's reference implementation, MIT) and
//! the colour model of `packages/tui/src/colors.ts` / `ansi16.ts`: the grammar of `parseColor`, OKLCH gamut clipping
//! by 20-step bisection, `mixColors` in OKLCH (shortest hue arc, achromatic inherits) or sRGB, `rgbToAnsi256` and the
//! Lab-based `rgbToAnsi16`. Rust has one copy of this maths; the three TypeScript copies are the source of truth.

use std::f64::consts::PI;

/// An sRGB colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct Rgb(pub u8, pub u8, pub u8);

impl Rgb {
    /// `#RRGGBB` or `#RGB`.
    pub fn from_hex(value: &str) -> Option<Self> {
        let hex = value.strip_prefix('#')?;
        if !hex.is_ascii() {
            return None;
        }
        let digit = |index: usize| u8::from_str_radix(hex.get(index..index + 1)?, 16).ok();
        match hex.len() {
            6 => Some(Self(
                u8::from_str_radix(hex.get(0..2)?, 16).ok()?,
                u8::from_str_radix(hex.get(2..4)?, 16).ok()?,
                u8::from_str_radix(hex.get(4..6)?, 16).ok()?,
            )),
            3 => Some(Self(digit(0)? * 17, digit(1)? * 17, digit(2)? * 17)),
            _ => None,
        }
    }

    /// `#rrggbb`.
    pub fn to_hex(self) -> String {
        format!("#{:02x}{:02x}{:02x}", self.0, self.1, self.2)
    }
}

/// OKLab channels in float precision (`[Oklab; 240]` palette lookup table: 2,880 bytes).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Oklab {
    pub l: f32,
    pub a: f32,
    pub b: f32,
}

/// OKLCH channels: lightness 0-1, chroma >= 0, hue in degrees.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Oklch {
    pub l: f64,
    pub c: f64,
    pub h: f64,
}

/// OKHSL channels: hue in degrees, saturation and lightness 0-1.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg(test)]
pub struct Okhsl {
    pub h: f64,
    pub s: f64,
    pub l: f64,
}

type Vector = [f64; 3];
type Matrix = [Vector; 3];

fn multiply(m: &Matrix, [x, y, z]: Vector) -> Vector {
    [
        m[0][0] * x + m[0][1] * y + m[0][2] * z,
        m[1][0] * x + m[1][1] * y + m[1][2] * z,
        m[2][0] * x + m[2][1] * y + m[2][2] * z,
    ]
}

const LINEAR_SRGB_TO_LMS: Matrix = [
    [0.4122214694707629, 0.5363325372617349, 0.0514459932675022],
    [0.2119034958178251, 0.6806995506452344, 0.1073969535369405],
    [0.0883024591900564, 0.2817188391361215, 0.6299787016738222],
];
const LMS_TO_LAB: Matrix = [
    [0.210454268309314, 0.793617774702305, -0.0040720430116193],
    [1.9779985324311684, -2.42859224204858, 0.450593709617411],
    [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const LAB_TO_LMS: Matrix = [
    [1.0, 0.3963377773761749, 0.2158037573099136],
    [1.0, -0.1055613458156586, -0.0638541728258133],
    [1.0, -0.0894841775298119, -1.2914855480194092],
];
const LMS_TO_LINEAR_SRGB: Matrix = [
    [4.076741636075958, -3.307711539258063, 0.2309699031821043],
    [-1.2684379732850315, 2.609757349287688, -0.341319376002657],
    [-0.0041960761386756, -0.7034186179359362, 1.7076146940746117],
];
/// Per sRGB channel: the (a, b) half-plane where that channel clips first, and the polynomial for the maximum
/// saturation there.
const SATURATION_FIT: [([f64; 2], [f64; 5]); 3] = [
    (
        [-1.8817031, -0.80936501],
        [1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245],
    ),
    (
        [1.8144408, -1.19445267],
        [0.73956515, -0.45954404, 0.08285427, 0.12541073, -0.14503204],
    ),
    (
        [0.13110758, 1.81333971],
        [1.35733652, -0.00915799, -1.1513021, -0.50559606, 0.00692167],
    ),
];
const K1: f64 = 0.206;
const K2: f64 = 0.03;
const K3: f64 = (1.0 + K1) / (1.0 + K2);

/// OKLab lightness to OKHSL lightness.
#[cfg(test)]
pub fn oklab_to_okhsl_lightness(x: f64) -> f64 {
    0.5 * (K3 * x - K1 + ((K3 * x - K1).powi(2) + 4.0 * K2 * K3 * x).sqrt())
}

fn okhsl_to_oklab_lightness(x: f64) -> f64 {
    (x * x + K1 * x) / (K3 * (x + K2))
}

fn linear_to_srgb(value: f64) -> f64 {
    if value > 0.003_130_8 {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    } else {
        12.92 * value
    }
}

fn srgb_to_linear(value: f64) -> f64 {
    if value <= 0.040_45 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

/// OKLab `[L, a, b]` to linear sRGB (0-1, may leave the gamut).
pub fn oklab_to_linear_srgb(lab: Vector) -> Vector {
    let lms = multiply(&LAB_TO_LMS, lab);
    multiply(
        &LMS_TO_LINEAR_SRGB,
        [lms[0].powi(3), lms[1].powi(3), lms[2].powi(3)],
    )
}

fn linear_srgb_to_oklab(rgb: Vector) -> Vector {
    let lms = multiply(&LINEAR_SRGB_TO_LMS, rgb);
    multiply(&LMS_TO_LAB, [lms[0].cbrt(), lms[1].cbrt(), lms[2].cbrt()])
}

/// sRGB channels to OKLab `[L, a, b]`.
pub fn rgb_to_oklab(rgb: Rgb) -> Vector {
    linear_srgb_to_oklab([
        srgb_to_linear(f64::from(rgb.0) / 255.0),
        srgb_to_linear(f64::from(rgb.1) / 255.0),
        srgb_to_linear(f64::from(rgb.2) / 255.0),
    ])
}

/// OKLab lightness of an sRGB colour, 0-1.
pub fn rgb_to_oklab_lightness(rgb: Rgb) -> f64 {
    rgb_to_oklab(rgb)[0]
}

fn channel_u8(value: f64) -> u8 {
    (linear_to_srgb(value).clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Linear sRGB to 8-bit channels, clipping out-of-gamut channels.
pub fn linear_srgb_to_rgb(linear: Vector) -> Rgb {
    Rgb(
        channel_u8(linear[0]),
        channel_u8(linear[1]),
        channel_u8(linear[2]),
    )
}

/// OKLab `[L, a, b]` to sRGB with channel clipping.
pub fn oklab_to_rgb(lab: Vector) -> Rgb {
    linear_srgb_to_rgb(oklab_to_linear_srgb(lab))
}

fn lms_slopes(a: f64, b: f64) -> Vector {
    [
        LAB_TO_LMS[0][1] * a + LAB_TO_LMS[0][2] * b,
        LAB_TO_LMS[1][1] * a + LAB_TO_LMS[1][2] * b,
        LAB_TO_LMS[2][1] * a + LAB_TO_LMS[2][2] * b,
    ]
}

fn dot(row: &Vector, values: Vector) -> f64 {
    row[0] * values[0] + row[1] * values[1] + row[2] * values[2]
}

fn max_saturation(a: f64, b: f64) -> f64 {
    let channel = SATURATION_FIT
        .iter()
        .enumerate()
        .position(|(index, ([x, y], _))| index == 2 || x * a + y * b > 1.0)
        .unwrap_or(2);
    let [k0, k1, k2, k3, k4] = SATURATION_FIT[channel].1;
    let weights = &LMS_TO_LINEAR_SRGB[channel];
    let saturation = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;

    let slopes = lms_slopes(a, b);
    let base = [
        1.0 + saturation * slopes[0],
        1.0 + saturation * slopes[1],
        1.0 + saturation * slopes[2],
    ];
    let f = dot(weights, [base[0].powi(3), base[1].powi(3), base[2].powi(3)]);
    let f1 = dot(
        weights,
        [
            3.0 * slopes[0] * base[0].powi(2),
            3.0 * slopes[1] * base[1].powi(2),
            3.0 * slopes[2] * base[2].powi(2),
        ],
    );
    let f2 = dot(
        weights,
        [
            6.0 * slopes[0].powi(2) * base[0],
            6.0 * slopes[1].powi(2) * base[1],
            6.0 * slopes[2].powi(2) * base[2],
        ],
    );
    saturation - (f * f1) / (f1 * f1 - 0.5 * f * f2)
}

fn cusp(a: f64, b: f64) -> (f64, f64) {
    let saturation = max_saturation(a, b);
    let linear = oklab_to_linear_srgb([1.0, saturation * a, saturation * b]);
    let peak = linear[0].max(linear[1]).max(linear[2]);
    let lightness = (1.0 / peak).cbrt();
    (lightness, lightness * saturation)
}

fn max_chroma(a: f64, b: f64, lightness: f64, (cusp_l, cusp_c): (f64, f64)) -> f64 {
    if lightness <= cusp_l {
        return (cusp_c * lightness) / cusp_l;
    }
    let t = (cusp_c * (lightness - 1.0)) / (cusp_l - 1.0);
    let slopes = lms_slopes(a, b);
    let lms = [
        lightness + t * slopes[0],
        lightness + t * slopes[1],
        lightness + t * slopes[2],
    ];
    let cubes = [lms[0].powi(3), lms[1].powi(3), lms[2].powi(3)];
    let first = [
        3.0 * slopes[0] * lms[0].powi(2),
        3.0 * slopes[1] * lms[1].powi(2),
        3.0 * slopes[2] * lms[2].powi(2),
    ];
    let second = [
        6.0 * slopes[0].powi(2) * lms[0],
        6.0 * slopes[1].powi(2) * lms[1],
        6.0 * slopes[2].powi(2) * lms[2],
    ];
    let step = |row: &Vector| {
        let f = dot(row, cubes) - 1.0;
        let f1 = dot(row, first);
        let f2 = dot(row, second);
        let u = f1 / (f1 * f1 - 0.5 * f * f2);
        if u >= 0.0 { -f * u } else { f64::MAX }
    };
    let least = step(&LMS_TO_LINEAR_SRGB[0])
        .min(step(&LMS_TO_LINEAR_SRGB[1]))
        .min(step(&LMS_TO_LINEAR_SRGB[2]));
    t + least
}

/// OKHSL's chroma reference points at lightness `l` and hue `(a, b)`: `[c0, cMid, cMax]`.
fn chroma_stops(l: f64, a: f64, b: f64) -> (f64, f64, f64) {
    let peak = cusp(a, b);
    let c_max = max_chroma(a, b, l, peak);
    let k = c_max / (l * (peak.1 / peak.0)).min((1.0 - l) * (peak.1 / (1.0 - peak.0)));
    let mid_s = 0.115_169_93
        + 1.0
            / (7.447_789_7
                + 4.159_012_4 * b
                + a * (-2.195_573_47
                    + 1.751_984_01 * b
                    + a * (-2.137_049_48 - 10.023_010_43 * b
                        + a * (-4.248_945_61 + 5.387_708_19 * b + 4.698_910_13 * a))));
    let mid_t = 0.112_396_42
        + 1.0
            / (1.613_203_2 - 0.681_243_79 * b
                + a * (0.403_706_12
                    + 0.901_481_23 * b
                    + a * (-0.270_879_43
                        + 0.612_239_9 * b
                        + a * (0.002_992_15 - 0.453_995_68 * b - 0.146_618_72 * a))));
    let c_mid = 0.9
        * k
        * (1.0 / (1.0 / (l * mid_s).powi(4) + 1.0 / ((1.0 - l) * mid_t).powi(4)))
            .sqrt()
            .sqrt();
    let c0 = (1.0 / (1.0 / (l * 0.4).powi(2) + 1.0 / ((1.0 - l) * 0.8).powi(2))).sqrt();
    (c0, c_mid, c_max)
}

/// OKHSL (hue in degrees, saturation and lightness 0-1) to sRGB.
pub fn okhsl_to_rgb(hue: f64, saturation: f64, lightness: f64) -> Rgb {
    let l = okhsl_to_oklab_lightness(lightness);
    let mut lab = [l, 0.0, 0.0];
    if l > 0.0 && l < 1.0 && saturation > 0.0 {
        let angle = (2.0 * PI * (((hue % 360.0) + 360.0) % 360.0)) / 360.0;
        let a = angle.cos();
        let b = angle.sin();
        let (c0, c_mid, c_max) = chroma_stops(l, a, b);
        let chroma = if saturation < 0.8 {
            let t = 1.25 * saturation;
            let k1 = 0.8 * c0;
            (t * k1) / (1.0 - (1.0 - k1 / c_mid) * t)
        } else {
            let t = 5.0 * (saturation - 0.8);
            let k1 = (0.2 * c_mid.powi(2) * 1.25_f64.powi(2)) / c0;
            c_mid + (t * k1) / (1.0 - (1.0 - k1 / (c_max - c_mid)) * t)
        };
        lab = [l, chroma * a, chroma * b];
    }
    oklab_to_rgb(lab)
}

/// sRGB to OKHSL; hue is 0 for grays.
#[cfg(test)]
pub fn rgb_to_okhsl(rgb: Rgb) -> Okhsl {
    let [l, lab_a, lab_b] = rgb_to_oklab(rgb);
    let chroma = lab_a.hypot(lab_b);
    let lightness = oklab_to_okhsl_lightness(l);
    if chroma < 1e-9 || lightness <= 0.0 || lightness >= 1.0 {
        return Okhsl {
            h: 0.0,
            s: 0.0,
            l: lightness,
        };
    }
    let hue = (lab_b.atan2(lab_a) * 180.0 / PI + 360.0) % 360.0;
    let (c0, c_mid, c_max) = chroma_stops(l, lab_a / chroma, lab_b / chroma);
    let saturation = if chroma < c_mid {
        let k1 = 0.8 * c0;
        0.8 * (chroma / (k1 + (1.0 - k1 / c_mid) * chroma))
    } else {
        let k1 = (0.2 * c_mid.powi(2) * 1.25_f64.powi(2)) / c0;
        let offset = chroma - c_mid;
        0.8 + 0.2 * (offset / (k1 + (1.0 - k1 / (c_max - c_mid)) * offset))
    };
    Okhsl {
        h: hue,
        s: saturation.clamp(0.0, 1.0),
        l: lightness,
    }
}

fn in_srgb_gamut(linear: Vector) -> bool {
    let epsilon = 1e-7;
    linear
        .iter()
        .all(|channel| *channel >= -epsilon && *channel <= 1.0 + epsilon)
}

/// OKLCH to sRGB with the hue held and the chroma reduced by 20-step bisection until the colour fits. The
/// achromatic colour is the fallback, so `oklch(100% 0.3 150)` maps to white.
pub fn oklch_to_rgb(oklch: Oklch) -> Rgb {
    let radians = oklch.h * PI / 180.0;
    let (sin, cos) = radians.sin_cos();
    let at_chroma = |chroma: f64| oklab_to_linear_srgb([oklch.l, chroma * cos, chroma * sin]);

    let direct = at_chroma(oklch.c);
    if in_srgb_gamut(direct) {
        return linear_srgb_to_rgb(direct);
    }
    let mut linear = at_chroma(0.0);
    let mut low = 0.0;
    let mut high = oklch.c;
    for _ in 0..20 {
        let chroma = (low + high) / 2.0;
        let candidate = at_chroma(chroma);
        if in_srgb_gamut(candidate) {
            low = chroma;
            linear = candidate;
        } else {
            high = chroma;
        }
    }
    linear_srgb_to_rgb(linear)
}

/// sRGB to OKLCH.
pub fn rgb_to_oklch(rgb: Rgb) -> Oklch {
    let [l, a, b] = rgb_to_oklab(rgb);
    Oklch {
        l,
        c: a.hypot(b),
        h: (b.atan2(a) * 180.0 / PI + 360.0) % 360.0,
    }
}

/// Mixes `from` toward `to` by `t` (0..=1) in float OKLCH along the shortest hue arc without premature
/// 8-bit sRGB rounding or gamut clipping. An achromatic end takes the other end's hue.
pub fn mix_oklch_lch(from: Oklch, to: Oklch, t: f32) -> Oklch {
    let t = f64::from(t.clamp(0.0, 1.0));
    let first_hue = if from.c < 1e-7 { to.h } else { from.h };
    let second_hue = if to.c < 1e-7 { first_hue } else { to.h };
    let hue_delta = ((second_hue - first_hue + 540.0) % 360.0) - 180.0;
    Oklch {
        l: from.l + (to.l - from.l) * t,
        c: from.c + (to.c - from.c) * t,
        h: (((first_hue + hue_delta * t) % 360.0) + 360.0) % 360.0,
    }
}

/// Mixes `a` toward `b` by `t` (0..=1) the way `mixColors` does by default: in OKLCH along the shortest hue arc. An
/// achromatic end takes the other end's hue.
pub fn mix_oklch(a: Rgb, b: Rgb, t: f32) -> Rgb {
    oklch_to_rgb(mix_oklch_lch(rgb_to_oklch(a), rgb_to_oklch(b), t))
}

/// A per-channel mix in sRGB (the surface fills and tool bands use it).
pub fn mix_srgb(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let t = f64::from(t.clamp(0.0, 1.0));
    let channel = |x: u8, y: u8| -> u8 {
        (f64::from(x) + (f64::from(y) - f64::from(x)) * t)
            .round()
            .clamp(0.0, 255.0) as u8
    };
    Rgb(channel(a.0, b.0), channel(a.1, b.1), channel(a.2, b.2))
}

// ---------------------------------------------------------------------------------------------------------------
// Palette model
// ---------------------------------------------------------------------------------------------------------------

/// The 16 ANSI colours as most terminals draw them (xterm defaults).
pub const ANSI16_RGB: [Rgb; 16] = [
    Rgb(0, 0, 0),
    Rgb(205, 0, 0),
    Rgb(0, 205, 0),
    Rgb(205, 205, 0),
    Rgb(0, 0, 238),
    Rgb(205, 0, 205),
    Rgb(0, 205, 205),
    Rgb(229, 229, 229),
    Rgb(127, 127, 127),
    Rgb(255, 0, 0),
    Rgb(0, 255, 0),
    Rgb(255, 255, 0),
    Rgb(92, 92, 255),
    Rgb(255, 0, 255),
    Rgb(0, 255, 255),
    Rgb(255, 255, 255),
];

const CUBE_VALUES: [u8; 6] = [0, 95, 135, 175, 215, 255];

/// The sRGB value of a 256-palette index: the ANSI16 table, the 6x6x6 cube, then 24 grays.
pub fn indexed_to_rgb(index: u8) -> Rgb {
    let index = usize::from(index);
    if index < 16 {
        return ANSI16_RGB[index];
    }
    if index < 232 {
        let cube = index - 16;
        return Rgb(
            CUBE_VALUES[cube / 36],
            CUBE_VALUES[(cube % 36) / 6],
            CUBE_VALUES[cube % 6],
        );
    }
    let gray = (8 + (index - 232) * 10) as u8;
    Rgb(gray, gray, gray)
}

fn rgb_to_oklab_f32(color: Rgb) -> Oklab {
    let [l, a, b] = rgb_to_oklab(color);
    Oklab {
        l: l as f32,
        a: a as f32,
        b: b as f32,
    }
}

fn oklab_delta_e_sq(first: Oklab, second: Oklab) -> f32 {
    let dl = first.l - second.l;
    let da = first.a - second.a;
    let db = first.b - second.b;
    dl * dl + da * da + db * db
}

/// Precomputed OKLab coordinates for xterm 256-colour palette indices `16..=255` (the 6×6×6 cube and 24-step gray ramp).
static ANSI256_LAB: std::sync::LazyLock<[Oklab; 240]> = std::sync::LazyLock::new(|| {
    std::array::from_fn(|offset| rgb_to_oklab_f32(indexed_to_rgb((16 + offset) as u8)))
});

/// Minimum OKLab lightness separation between a painted surface band and the terminal background in 256-colour mode.
pub const SURFACE_MIN_DELTA_L: f32 = 0.035;

/// The nearest 256-palette index (`16..=255`) by minimum Euclidean OKLab `ΔE² = ΔL² + Δa² + Δb²` across both the
/// 6×6×6 cube and the 24-step grayscale ramp.
pub fn rgb_to_ansi256(color: Rgb) -> u8 {
    let target = rgb_to_oklab_f32(color);
    let table = &*ANSI256_LAB;
    let mut best = 0usize;
    let mut best_dist = oklab_delta_e_sq(target, table[0]);
    for (offset, &lab) in table.iter().enumerate().skip(1) {
        let dist = oklab_delta_e_sq(target, lab);
        if dist < best_dist {
            best = offset;
            best_dist = dist;
        }
    }
    (16 + best) as u8
}

/// The nearest 256-palette index (`16..=255`) for a painted surface band that remains visually separated from
/// `terminal_bg`: distinct palette index from `rgb_to_ansi256(terminal_bg)` and `|ΔL| >= SURFACE_MIN_DELTA_L`.
pub fn rgb_to_ansi256_surface(color: Rgb, terminal_bg: Rgb) -> u8 {
    let target = rgb_to_oklab_f32(color);
    let bg_lab = rgb_to_oklab_f32(terminal_bg);
    let bg_index = rgb_to_ansi256(terminal_bg);
    let table = &*ANSI256_LAB;
    let mut best: Option<usize> = None;
    let mut best_dist = f32::INFINITY;
    for (offset, &lab) in table.iter().enumerate() {
        let index = (16 + offset) as u8;
        if index == bg_index || (lab.l - bg_lab.l).abs() < SURFACE_MIN_DELTA_L {
            continue;
        }
        let dist = oklab_delta_e_sq(target, lab);
        if dist < best_dist {
            best = Some(offset);
            best_dist = dist;
        }
    }
    best.map_or_else(|| rgb_to_ansi256(color), |offset| (16 + offset) as u8)
}

/// The 256-palette index nearest `color` in OKLab whose contrast with every `(background, floor)` pair holds. The plain
/// nearest colour stays when it already holds, or when nothing in the palette does.
pub fn rgb_to_ansi256_readable(color: Rgb, against: &[(Rgb, f64)]) -> u8 {
    let holds = |index: u8| {
        let candidate = indexed_to_rgb(index);
        against
            .iter()
            .all(|(background, floor)| wcag_contrast(candidate, *background) >= *floor)
    };
    let nearest = rgb_to_ansi256(color);
    if holds(nearest) {
        return nearest;
    }
    let target = rgb_to_oklab_f32(color);
    let table = &*ANSI256_LAB;
    (0..240usize)
        .filter(|offset| holds((16 + *offset) as u8))
        .min_by(|a, b| {
            oklab_delta_e_sq(target, table[*a]).total_cmp(&oklab_delta_e_sq(target, table[*b]))
        })
        .map_or(nearest, |offset| (16 + offset) as u8)
}

/// Preserves `color`'s OKLCH hue and chroma while adjusting its OKLab lightness by the smallest amount needed to meet
/// every `(background, floor)` WCAG contrast requirement. Returns `color` unchanged when it already holds.
pub fn rgb_readable(color: Rgb, against: &[(Rgb, f64)]) -> Rgb {
    let holds = |candidate: Rgb| {
        against
            .iter()
            .all(|(background, floor)| wcag_contrast(candidate, *background) >= *floor)
    };
    if against.is_empty() || holds(color) {
        return color;
    }
    let orig = rgb_to_oklch(color);
    let search = |target_l: f64| -> Option<(f64, Rgb)> {
        let end = oklch_to_rgb(Oklch {
            l: target_l,
            c: orig.c,
            h: orig.h,
        });
        if !holds(end) {
            return None;
        }
        let mut lo = orig.l;
        let mut hi = target_l;
        let mut best_l = target_l;
        let mut best_rgb = end;
        for _ in 0..16 {
            let mid = (lo + hi) * 0.5;
            let candidate = oklch_to_rgb(Oklch {
                l: mid,
                c: orig.c,
                h: orig.h,
            });
            if holds(candidate) {
                best_l = mid;
                best_rgb = candidate;
                hi = mid;
            } else {
                lo = mid;
            }
        }
        Some(((best_l - orig.l).abs(), best_rgb))
    };
    match (search(1.0), search(0.0)) {
        (Some((dl_up, up)), Some((dl_down, down))) => {
            if dl_up <= dl_down {
                up
            } else {
                down
            }
        }
        (Some((_, up)), None) => up,
        (None, Some((_, down))) => down,
        (None, None) => {
            // Neither extreme satisfies all backgrounds simultaneously; pick the one with higher minimum margin.
            let margin = |candidate: Rgb| {
                against
                    .iter()
                    .map(|(bg, floor)| wcag_contrast(candidate, *bg) - *floor)
                    .fold(f64::INFINITY, f64::min)
            };
            let white = Rgb(255, 255, 255);
            let black = Rgb(0, 0, 0);
            if margin(white) >= margin(black) {
                white
            } else {
                black
            }
        }
    }
}

const CHROMATIC: [usize; 12] = [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14];
const GRAYS: [usize; 4] = [0, 7, 8, 15];
/// Below this OKLab chroma a colour reads as gray.
const GRAY_CHROMA: f64 = 0.04;
/// A hue gap of 30 degrees costs as much as a lightness gap of 0.5.
const HUE_STEP: f64 = PI / 6.0;
const LIGHTNESS_STEP: f64 = 0.5;

fn nearest(indexes: &[usize], cost: impl Fn(usize) -> f64) -> usize {
    let mut best = indexes[0];
    let mut best_cost = cost(best);
    for index in indexes {
        let next = cost(*index);
        if next < best_cost {
            best = *index;
            best_cost = next;
        }
    }
    best
}

/// `ANSI16_LAB` and `ANSI16_HUE`: the OKLab lightness and hue of the 16 colours, computed once.
static ANSI16_LAB: std::sync::LazyLock<[(f64, f64); 16]> = std::sync::LazyLock::new(|| {
    ANSI16_RGB.map(|rgb| {
        let [l, a, b] = rgb_to_oklab(rgb);
        (l, b.atan2(a))
    })
});

/// The ANSI colour (0-15) closest to `color`: grays by lightness, other colours by hue first.
pub fn rgb_to_ansi16(color: Rgb) -> u8 {
    let [l, a, b] = rgb_to_oklab(color);
    let table = &*ANSI16_LAB;
    if a.hypot(b) < GRAY_CHROMA {
        return nearest(&GRAYS, |index| (table[index].0 - l).abs()) as u8;
    }
    let hue = b.atan2(a);
    nearest(&CHROMATIC, |index| {
        let (lightness, ansi_hue) = table[index];
        let gap = (hue - ansi_hue).abs();
        let turn = gap.min(2.0 * PI - gap) / HUE_STEP;
        turn * turn + ((l - lightness) / LIGHTNESS_STEP).powi(2)
    }) as u8
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------------

/// Whether `text` matches the TypeScript `NUMBER_PATTERN` (no `inf` or `nan`).
fn is_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if matches!(bytes.first(), Some(b'+' | b'-')) {
        index += 1;
    }
    let digits = |from: usize| {
        bytes[from..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count()
    };
    let whole = digits(index);
    index += whole;
    let mut fraction = 0;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        fraction = digits(index);
        index += fraction;
    }
    if whole == 0 && fraction == 0 {
        return false;
    }
    if matches!(bytes.get(index), Some(b'e' | b'E')) {
        index += 1;
        if matches!(bytes.get(index), Some(b'+' | b'-')) {
            index += 1;
        }
        let exponent = digits(index);
        if exponent == 0 {
            return false;
        }
        index += exponent;
    }
    index == bytes.len()
}

/// A number with an optional trailing suffix (`%` or `deg`), as `(value, had_suffix)`.
fn number_with(token: &str, suffix: &str) -> Option<(f64, bool)> {
    let (body, had) = match token.to_ascii_lowercase().strip_suffix(suffix) {
        Some(body) => (body.to_string(), true),
        None => (token.to_string(), false),
    };
    if !is_number(&body) {
        return None;
    }
    // `requireFinite`: `1e999` parses to infinity, which the TypeScript constructors reject.
    body.parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
        .map(|value| (value, had))
}

/// `oklch(L C H)` and `okhsl(H S L)` theme values: `%` on L (oklch) or S and L (okhsl), `deg` on H, range checks as
/// the TypeScript grammar. `None` for anything else.
pub fn parse_css_color(value: &str) -> Option<Rgb> {
    let text = value.trim();
    let lower = text.to_ascii_lowercase();
    let (is_oklch, inner) = match lower.strip_prefix("oklch(") {
        Some(rest) => (true, rest),
        None => (false, lower.strip_prefix("okhsl(")?),
    };
    let inner = inner.strip_suffix(')')?;
    let parts: Vec<&str> = inner.split_whitespace().collect();
    if parts.len() != 3 {
        return None;
    }
    if is_oklch {
        let (lightness, percent) = number_with(parts[0], "%")?;
        let lightness = lightness / if percent { 100.0 } else { 1.0 };
        let (chroma, _) = number_with(parts[1], "")?;
        let (hue, _) = number_with(parts[2], "deg")?;
        if !(0.0..=1.0).contains(&lightness) || chroma < 0.0 {
            return None;
        }
        Some(oklch_to_rgb(Oklch {
            l: lightness,
            c: chroma,
            h: ((hue % 360.0) + 360.0) % 360.0,
        }))
    } else {
        let (hue, _) = number_with(parts[0], "deg")?;
        let (saturation, s_percent) = number_with(parts[1], "%")?;
        let (lightness, l_percent) = number_with(parts[2], "%")?;
        let saturation = saturation / if s_percent { 100.0 } else { 1.0 };
        let lightness = lightness / if l_percent { 100.0 } else { 1.0 };
        if !(0.0..=1.0).contains(&saturation) || !(0.0..=1.0).contains(&lightness) {
            return None;
        }
        Some(okhsl_to_rgb(hue, saturation, lightness))
    }
}

/// An OSC 10/11/4 colour value: `rgb:R/G/B` (1-4 hex digits per channel), `rgba:`, `#rrggbb` or `#rrrrggggbbbb`.
pub fn parse_osc_color(value: &str) -> Option<Rgb> {
    let value = value.trim();
    let channel = |text: &str| -> Option<u8> {
        if text.is_empty() || text.len() > 8 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let max = 16f64.powi(text.len() as i32) - 1.0;
        let parsed = u64::from_str_radix(text, 16).ok()? as f64;
        Some((parsed / max * 255.0).round() as u8)
    };
    if let Some(hex) = value.strip_prefix('#') {
        return match hex.len() {
            6 => Rgb::from_hex(value),
            12 if hex.is_ascii() => Some(Rgb(
                channel(&hex[0..4])?,
                channel(&hex[4..8])?,
                channel(&hex[8..12])?,
            )),
            _ => None,
        };
    }
    let lower = value.to_ascii_lowercase();
    let spec = lower
        .strip_prefix("rgba:")
        .or_else(|| lower.strip_prefix("rgb:"))
        .unwrap_or(&lower);
    let mut parts = spec.split('/');
    let red = channel(parts.next()?)?;
    let green = channel(parts.next()?)?;
    let blue = channel(parts.next()?)?;
    Some(Rgb(red, green, blue))
}

// ---------------------------------------------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------------------------------------------

/// WCAG 2 relative luminance.
fn relative_luminance(rgb: Rgb) -> f64 {
    let linear = |channel: u8| {
        let value = f64::from(channel) / 255.0;
        if value <= 0.040_45 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(rgb.0) + 0.7152 * linear(rgb.1) + 0.0722 * linear(rgb.2)
}

/// WCAG 2 contrast ratio, 1-21.
pub fn wcag_contrast(first: Rgb, second: Rgb) -> f64 {
    let a = relative_luminance(first);
    let b = relative_luminance(second);
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

/// Dark or light from a terminal's reported colours (`terminalAppearance`): the direction of its own foreground when
/// text can be readable that way, else dark when white text contrasts more than black. `true` means light.
pub fn terminal_is_light(background: Rgb, foreground: Option<Rgb>) -> bool {
    let white_contrast = wcag_contrast(Rgb(255, 255, 255), background);
    let black_contrast = wcag_contrast(Rgb(0, 0, 0), background);
    if let Some(foreground) = foreground {
        let foreground_l = rgb_to_oklab_lightness(foreground);
        let background_l = rgb_to_oklab_lightness(background);
        if (foreground_l - background_l).abs() > 0.05 {
            let dark = foreground_l > background_l;
            let best = if dark { white_contrast } else { black_contrast };
            if best >= 4.5 {
                return !dark;
            }
        }
    }
    white_contrast < black_contrast
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex() {
        assert_eq!(Rgb::from_hex("#C084FC"), Some(Rgb(0xC0, 0x84, 0xFC)));
        assert_eq!(Rgb::from_hex("#fff"), Some(Rgb(255, 255, 255)));
        assert_eq!(Rgb::from_hex("C084FC"), None);
        assert_eq!(Rgb::from_hex("#12345"), None);
        assert_eq!(Rgb::from_hex("#é12345"), None);
        assert_eq!(Rgb(0xC0, 0x84, 0xFC).to_hex(), "#c084fc");
    }

    #[test]
    fn mixes_endpoints() {
        let a = Rgb(0, 0, 0);
        let b = Rgb(255, 255, 255);
        assert_eq!(mix_oklch(a, b, 0.0), a);
        assert_eq!(mix_oklch(a, b, 1.0), b);
        assert_eq!(mix_srgb(a, b, 0.4), Rgb(102, 102, 102));
    }

    fn hex(value: &str) -> Option<String> {
        parse_css_color(value).map(Rgb::to_hex)
    }

    #[test]
    fn oklch_and_okhsl_match_the_typescript_reference() {
        assert_eq!(hex("oklch(0.7 0.15 150)").as_deref(), Some("#4cb86a"));
        assert_eq!(hex("oklch(70% 0.15 150deg)").as_deref(), Some("#4cb86a"));
        assert_eq!(hex("OKLCH( 70% 0.15 150deg )").as_deref(), Some("#4cb86a"));
        assert_eq!(hex("oklch(100% 0.3 150)").as_deref(), Some("#ffffff"));
        assert_eq!(hex("oklch(0.5 0.4 30)").as_deref(), Some("#bb0c00"));
        assert_eq!(hex("okhsl(262 14% 16%)").as_deref(), Some("#21252c"));
        assert_eq!(hex("okhsl(120 0.5 0.5)").as_deref(), Some("#717e47"));
        assert_eq!(hex("okhsl(0 1 0.5)").as_deref(), Some("#d70071"));
        assert_eq!(hex("okhsl(53 51% 24%)").as_deref(), Some("#4e2f1b"));
        // `parseColor` in `packages/common/src/terminal-color-model.ts`, run with node.
        assert_eq!(hex("oklch(0.62 0.19 260)").as_deref(), Some("#3a81f6"));
        assert_eq!(hex("okhsl(200 60% 70%)").as_deref(), Some("#61bcc1"));
        assert_eq!(hex("oklch(0.62 0.19 -100)").as_deref(), Some("#3a81f6"));
        assert_eq!(hex("oklch(62% 1.9e-1 260DEG)").as_deref(), Some("#3a81f6"));
    }

    #[test]
    fn rejects_out_of_range_and_malformed_values() {
        for bad in [
            "oklch(1.5 0.1 10)",
            "oklch(0.5 -0.1 10)",
            "oklch(0.5 0.1)",
            "oklch(inf 0.1 10)",
            "oklch(0.5 0.1 10",
            "okhsl(10 120% 50%)",
            "okhsl(10 0.5 2)",
            "okhsl(a b c)",
            "rgb(1 2 3)",
            // Infinite numbers fail `requireFinite` in the TypeScript constructors.
            "oklch(0.5 1e999 10)",
            "oklch(0.5 0.1 1e999)",
            "okhsl(1e999 50% 50%)",
            "oklch(0.5 0.1 10 5)",
            "",
        ] {
            assert_eq!(parse_css_color(bad), None, "{bad}");
        }
    }

    #[test]
    fn oklch_mix_matches_the_typescript_reference() {
        let mix = |a: &str, b: &str, t: f32| {
            mix_oklch(
                Rgb::from_hex(a).unwrap_or_default(),
                Rgb::from_hex(b).unwrap_or_default(),
                t,
            )
            .to_hex()
        };
        assert_eq!(mix("#C084FC", "#22D3EE", 0.5), "#7fb2ff");
        assert_eq!(mix("#C084FC", "#22D3EE", 0.3), "#98a3ff");
        assert_eq!(mix("#ff0000", "#0000ff", 0.5), "#b200b8");
        assert_eq!(mix("#ffffff", "#0000ff", 0.5), "#79a4ff");
        assert_eq!(mix("#808080", "#ff0000", 0.25), "#a5746c");
        assert_eq!(mix("#C084FC", "#161B22", 0.4), "#655ea6");
    }

    #[test]
    fn okhsl_round_trips_a_known_colour() {
        let okhsl = rgb_to_okhsl(Rgb(0xC0, 0x84, 0xFC));
        assert!((okhsl.h - 305.503_755).abs() < 1e-3);
        assert!((okhsl.s - 0.935_564).abs() < 1e-4);
        assert!((okhsl.l - 0.676_476).abs() < 1e-4);
        let gray = rgb_to_okhsl(Rgb(128, 128, 128));
        assert_eq!((gray.h, gray.s), (0.0, 0.0));
    }

    #[test]
    fn degrades_to_the_nearest_palette_colour() {
        let cases = [
            ("#C084FC", 141, 13),
            ("#161B22", 234, 0),
            ("#808080", 244, 8),
            ("#ff0000", 196, 9),
            ("#e5e5e7", 254, 7),
            ("#5f87af", 67, 4),
            ("#ffd7af", 223, 9),
            ("#101010", 233, 0),
            ("#fafafa", 231, 15),
            ("#7aa2f7", 75, 12),
            ("#00aa00", 34, 2),
            // `foregroundAnsi(parseColor(v), "256color" | "16color")` with node.
            ("#123456", 236, 4),
            ("#abcdef", 153, 4),
            ("#73daca", 80, 6),
        ];
        for (value, ansi256, ansi16) in cases {
            let rgb = Rgb::from_hex(value).unwrap_or_default();
            assert_eq!(rgb_to_ansi256(rgb), ansi256, "{value} 256");
            assert_eq!(rgb_to_ansi16(rgb), ansi16, "{value} 16");
        }
    }

    #[test]
    fn palette_indices_map_to_rgb() {
        assert_eq!(indexed_to_rgb(1), Rgb(205, 0, 0));
        assert_eq!(indexed_to_rgb(16), Rgb(0, 0, 0));
        assert_eq!(indexed_to_rgb(141), Rgb(175, 135, 255));
        assert_eq!(indexed_to_rgb(231), Rgb(255, 255, 255));
        assert_eq!(indexed_to_rgb(232), Rgb(8, 8, 8));
        assert_eq!(indexed_to_rgb(255), Rgb(238, 238, 238));
    }

    #[test]
    fn parses_osc_colour_replies() {
        assert_eq!(
            parse_osc_color("rgb:ffff/0000/8080"),
            Some(Rgb(255, 0, 128))
        );
        assert_eq!(parse_osc_color("rgb:ff/00/80"), Some(Rgb(255, 0, 128)));
        assert_eq!(parse_osc_color("#102030"), Some(Rgb(16, 32, 48)));
        assert_eq!(parse_osc_color("#ffff00008080"), Some(Rgb(255, 0, 128)));
        assert_eq!(parse_osc_color("rgb:ff/00"), None);
        assert_eq!(parse_osc_color("blue"), None);
    }

    #[test]
    fn classifies_terminal_appearance() {
        assert!(!terminal_is_light(Rgb(0, 0, 0), None));
        assert!(terminal_is_light(Rgb(255, 255, 255), None));
        assert!(terminal_is_light(Rgb(250, 250, 250), Some(Rgb(20, 20, 20))));
        assert!(!terminal_is_light(
            Rgb(20, 20, 20),
            Some(Rgb(230, 230, 230))
        ));
    }

    #[test]
    fn ansi256_surface_stays_distinct_from_terminal_background() {
        let light_selected = Rgb::from_hex("#EFE9FC").unwrap();
        let light_idx = rgb_to_ansi256_surface(light_selected, Rgb(255, 255, 255));
        assert_ne!(
            light_idx, 231,
            "octocode-light SelectedBg must not collapse to #FFFFFF"
        );
        let dl_light = (rgb_to_oklab(indexed_to_rgb(light_idx))[0]
            - rgb_to_oklab(Rgb(255, 255, 255))[0])
            .abs();
        assert!(dl_light >= f64::from(SURFACE_MIN_DELTA_L) - 1e-6);

        for hex in ["#141923", "#241E38"] {
            let surface = Rgb::from_hex(hex).unwrap();
            let idx = rgb_to_ansi256_surface(surface, Rgb(0, 0, 0));
            assert_ne!(idx, 16, "{hex} must not collapse to #000000");
            assert_ne!(idx, 17, "{hex} must not collapse to #00005f");
        }
    }

    #[test]
    fn rgb_readable_lifts_or_deepens_lightness_to_meet_wcag() {
        let dark_bg = Rgb::from_hex("#2e3440").unwrap();
        let low_fg = Rgb::from_hex("#4c566a").unwrap();
        assert!(wcag_contrast(low_fg, dark_bg) < 4.5);
        let fixed = rgb_readable(low_fg, &[(dark_bg, 4.5)]);
        assert!(wcag_contrast(fixed, dark_bg) >= 4.5);

        let light_bg = Rgb::from_hex("#fafafa").unwrap();
        let pale_fg = Rgb::from_hex("#c0c0c0").unwrap();
        let fixed_light = rgb_readable(pale_fg, &[(light_bg, 4.5)]);
        assert!(wcag_contrast(fixed_light, light_bg) >= 4.5);
    }
}
