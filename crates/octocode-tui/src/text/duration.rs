//! Duration formatting, mirroring `formatDuration` (`packages/coding-agent/src/utils/duration.ts`):
//! `45s`, `2m14s`, `15m`, `1h03m`, `2h`; precise adds `850ms`, `1.2s`; compact is `45m`, `1h 33m`, `2d 3h`.

use std::time::Duration;

use super::number::js_round;

fn pad(value: u64, unit: &str) -> String {
    if value == 0 {
        String::new()
    } else {
        format!("{value:02}{unit}")
    }
}

fn coarse(ms: f64) -> String {
    let seconds = js_round(ms / 1000.0) as u64;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        format!("{minutes}m{}", pad(seconds % 60, "s"))
    } else {
        format!("{}h{}", minutes / 60, pad(minutes % 60, "m"))
    }
}

fn millis(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// `formatDuration(ms)`.
pub fn format_duration(duration: Duration) -> String {
    coarse(millis(duration))
}

/// `formatDuration(ms, true)`: sub-10 s detail for timings.
pub fn format_duration_precise(duration: Duration) -> String {
    let ms = millis(duration);
    if ms < 999.5 {
        return format!("{}ms", js_round(ms) as u64);
    }
    if ms < 9_950.0 {
        let tenths = js_round(ms / 100.0) as u64;
        return if tenths.is_multiple_of(10) {
            format!("{}s", tenths / 10)
        } else {
            format!("{}.{}s", tenths / 10, tenths % 10)
        };
    }
    coarse(ms)
}

/// `formatDuration(ms, { style: "compact" })`: the two largest units from minutes up; empty under a minute.
pub fn format_duration_compact(duration: Duration) -> String {
    let mins = duration.as_secs() / 60;
    if mins < 1 {
        return String::new();
    }
    if mins < 60 {
        return format!("{mins}m");
    }
    let hours = mins / 60;
    if hours < 24 {
        return if mins.is_multiple_of(60) {
            format!("{hours}h")
        } else {
            format!("{hours}h {}m", mins % 60)
        };
    }
    let days = hours / 24;
    if hours.is_multiple_of(24) {
        format!("{days}d")
    } else {
        format!("{days}d {}h", hours % 24)
    }
}

/// Milliseconds (possibly fractional, possibly negative) as a `Duration`, clamped at zero.
pub fn duration_from_ms(ms: f64) -> Duration {
    if ms.is_finite() && ms > 0.0 {
        Duration::from_secs_f64(ms / 1000.0)
    } else {
        Duration::ZERO
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    #[test]
    fn formats_coarse_durations() {
        assert_eq!(format_duration(ms(0)), "0s");
        assert_eq!(format_duration(ms(45_000)), "45s");
        assert_eq!(format_duration(ms(134_000)), "2m14s");
        assert_eq!(format_duration(ms(124_000)), "2m04s");
        assert_eq!(format_duration(ms(900_000)), "15m");
        assert_eq!(format_duration(ms(3_780_000)), "1h03m");
        assert_eq!(format_duration(ms(7_200_000)), "2h");
        assert_eq!(format_duration(ms(59_600)), "1m");
    }

    #[test]
    fn formats_precise_durations() {
        assert_eq!(format_duration_precise(ms(850)), "850ms");
        assert_eq!(format_duration_precise(ms(1_200)), "1.2s");
        assert_eq!(format_duration_precise(ms(6_000)), "6s");
        assert_eq!(format_duration_precise(ms(9_960)), "10s");
        assert_eq!(format_duration_precise(ms(999)), "999ms");
        assert_eq!(format_duration_precise(ms(1_000)), "1s");
        assert_eq!(format_duration_precise(ms(1_250)), "1.3s");
    }

    #[test]
    fn formats_compact_durations() {
        assert_eq!(format_duration_compact(ms(30_000)), "");
        assert_eq!(format_duration_compact(ms(45 * 60_000)), "45m");
        assert_eq!(format_duration_compact(ms(93 * 60_000)), "1h 33m");
        assert_eq!(format_duration_compact(ms(120 * 60_000)), "2h");
        assert_eq!(format_duration_compact(ms(51 * 3_600_000)), "2d 3h");
    }

    #[test]
    fn clamps_negative_milliseconds() {
        assert_eq!(duration_from_ms(-5.0), Duration::ZERO);
        assert_eq!(duration_from_ms(1500.0), Duration::from_millis(1500));
    }
}
