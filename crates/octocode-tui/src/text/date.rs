//! Calendar helpers: ISO timestamps, calendar fields in UTC and local time, and `formatAge` buckets.

/// Calendar fields of an instant: `(year, month 1-12, day, hour, minute, weekday 0 = Sunday)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Civil {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    pub hour: i64,
    pub minute: i64,
    pub weekday: i64,
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

impl Civil {
    pub fn weekday_name(&self) -> &'static str {
        WEEKDAYS[usize::try_from(self.weekday.rem_euclid(7)).unwrap_or(0)]
    }

    pub fn month_name(&self) -> &'static str {
        MONTHS[usize::try_from((self.month - 1).rem_euclid(12)).unwrap_or(0)]
    }

    /// Days since the epoch of this calendar date (Howard Hinnant's `days_from_civil`).
    pub fn day_number(&self) -> i64 {
        days_from_civil(self.year, self.month, self.day)
    }
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Milliseconds since the epoch of an ISO 8601 timestamp (`2026-12-01T14:32:05.123Z`; a `+hh:mm` offset counts).
pub fn parse_iso_ms(text: &str) -> Option<f64> {
    let (date, time) = text.split_once('T')?;
    let mut parts = date.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: i64 = parts.next()?.parse().ok()?;
    let day: i64 = parts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (clock_text, offset_minutes) = match time.find(['Z', '+', '-']) {
        Some(at) => {
            let (clock, zone) = time.split_at(at);
            let offset = match zone.as_bytes().first() {
                Some(b'+') | Some(b'-') => {
                    let sign = if zone.starts_with('-') { -1.0 } else { 1.0 };
                    let digits: String = zone[1..].chars().filter(char::is_ascii_digit).collect();
                    let hours: f64 = digits.get(..2).and_then(|h| h.parse().ok()).unwrap_or(0.0);
                    let minutes: f64 = digits.get(2..4).and_then(|m| m.parse().ok()).unwrap_or(0.0);
                    sign * (hours * 60.0 + minutes)
                }
                _ => 0.0,
            };
            (clock, offset)
        }
        None => (time, 0.0),
    };
    let mut clock = clock_text.split(':');
    let hour: f64 = clock.next()?.parse().ok()?;
    let minute: f64 = clock.next().unwrap_or("0").parse().ok()?;
    let second: f64 = clock.next().unwrap_or("0").parse().ok()?;
    let days = days_from_civil(year, month, day);
    Some(
        days as f64 * 86_400_000.0 + hour * 3_600_000.0 + minute * 60_000.0 + second * 1_000.0
            - offset_minutes * 60_000.0,
    )
}

/// The calendar fields of epoch milliseconds in UTC.
pub fn civil_utc(ms: f64) -> Civil {
    let total_minutes = (ms / 60_000.0).floor() as i64;
    let days = total_minutes.div_euclid(1_440);
    let minutes = total_minutes.rem_euclid(1_440);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = if month <= 2 { year + 1 } else { year };
    Civil {
        year,
        month,
        day,
        hour: minutes / 60,
        minute: minutes % 60,
        // 1970-01-01 was a Thursday.
        weekday: (days + 4).rem_euclid(7),
    }
}

/// The calendar fields of epoch milliseconds in the local time zone (as Node's `Date` reads them), UTC when the
/// platform cannot say.
#[cfg(unix)]
pub fn civil_local(ms: f64) -> Civil {
    let seconds = (ms / 1000.0).floor() as libc::time_t;
    // SAFETY: `libc::tm` is plain old data for which all-zero bytes are a valid value.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers are valid for the call; `localtime_r` is thread-safe and writes only into `tm`.
    let converted = unsafe { !libc::localtime_r(&seconds, &mut tm).is_null() };
    if !converted {
        return civil_utc(ms);
    }
    Civil {
        year: i64::from(tm.tm_year) + 1900,
        month: i64::from(tm.tm_mon) + 1,
        day: i64::from(tm.tm_mday),
        hour: i64::from(tm.tm_hour),
        minute: i64::from(tm.tm_min),
        weekday: i64::from(tm.tm_wday),
    }
}

#[cfg(not(unix))]
pub fn civil_local(ms: f64) -> Civil {
    civil_utc(ms)
}

/// Local calendar days from `then_ms` to `now_ms` (`startOfDay(now) - startOfDay(date)` in days).
pub fn local_days_between(then_ms: f64, now_ms: f64) -> i64 {
    civil_local(now_ms).day_number() - civil_local(then_ms).day_number()
}

/// `just now`, `5m ago`, `3h ago`, `2d ago`, `4w ago`, `6mo ago`, `2y ago` (`formatAge`).
pub fn format_age(then_ms: f64, now_ms: f64) -> String {
    let diff = now_ms - then_ms;
    let minutes = (diff / 60_000.0).floor() as i64;
    let hours = (diff / 3_600_000.0).floor() as i64;
    let days = (diff / 86_400_000.0).floor() as i64;
    if minutes < 1 {
        "just now".to_string()
    } else if minutes < 60 {
        format!("{minutes}m ago")
    } else if hours < 24 {
        format!("{hours}h ago")
    } else if days < 7 {
        format!("{days}d ago")
    } else if days < 30 {
        format!("{}w ago", days / 7)
    } else if days < 365 {
        format!("{}mo ago", days / 30)
    } else {
        format!("{}y ago", days / 365)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trips_through_civil_time() {
        let ms = parse_iso_ms("2026-12-01T14:32:05.250Z").expect("parses");
        let civil = civil_utc(ms);
        assert_eq!(
            (civil.year, civil.month, civil.day, civil.hour, civil.minute),
            (2026, 12, 1, 14, 32)
        );
        assert_eq!(civil.weekday_name(), "Tue");
        let leap = civil_utc(parse_iso_ms("2024-02-29T00:00:00Z").expect("parses"));
        assert_eq!((leap.year, leap.month, leap.day), (2024, 2, 29));
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0.0));
        assert_eq!(parse_iso_ms("1970-01-01T01:00:00+01:00"), Some(0.0));
        assert_eq!(parse_iso_ms("not a date"), None);
    }

    #[test]
    fn ages_use_the_node_buckets() {
        let now = 1_000_000_000_000.0;
        assert_eq!(format_age(now - 30_000.0, now), "just now");
        assert_eq!(format_age(now - 5.0 * 60_000.0, now), "5m ago");
        assert_eq!(format_age(now - 3.0 * 3_600_000.0, now), "3h ago");
        assert_eq!(format_age(now - 2.0 * 86_400_000.0, now), "2d ago");
        assert_eq!(format_age(now - 15.0 * 86_400_000.0, now), "2w ago");
        assert_eq!(format_age(now - 70.0 * 86_400_000.0, now), "2mo ago");
        assert_eq!(format_age(now - 800.0 * 86_400_000.0, now), "2y ago");
    }
}
