/**
 * Just enough RFC 5545 to answer "when does this automation fire next?" for the
 * schedule triggers the Devin API stores, e.g.
 *   DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=DAILY;BYHOUR=13;BYMINUTE=20
 * or a bare `FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0` (UTC). Supports DAILY,
 * WEEKLY, MONTHLY and HOURLY with BYDAY / BYHOUR / BYMINUTE / BYMONTHDAY and
 * DTSTART as the lower bound. Rules we can't evaluate exactly (INTERVAL > 1,
 * COUNT, UNTIL, BYSETPOS…) parse to null and show as "no schedule" rather than
 * as a wrong time.
 */
export interface Recurrence {
  tz: string;
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'HOURLY';
  byDay: number[] | null;
  byHour: number[];
  byMinute: number[];
  byMonthDay: number[] | null;
  /** DTSTART as an instant: nothing occurs before it. 0 when absent. */
  start: number;
}

const WEEKDAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

interface Wall {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  wd: number;
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of `ts` in `tz`. */
function wallClock(ts: number, tz: string): Wall {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  }).formatToParts(new Date(ts));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    h: Number(get('hour')) % 24,
    mi: Number(get('minute')),
    wd: WEEKDAYS[get('weekday').slice(0, 2).toUpperCase()] ?? 0,
  };
}

/** The instant at which `tz` shows the given wall-clock time (DST gaps resolve forward). */
function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const wanted = Date.UTC(y, m - 1, d, h, mi);
  let guess = wanted;
  for (let i = 0; i < 3; i++) {
    const w = wallClock(guess, tz);
    const shown = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
    if (shown === wanted) break;
    guess += wanted - shown;
  }
  return guess;
}

function numList(v: string | undefined, lo: number, hi: number): number[] | null {
  if (!v) return null;
  const out = v
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n >= lo && n <= hi);
  return out.length ? [...new Set(out)].sort((a, b) => a - b) : null;
}

export function parseRecurrence(text: string): Recurrence | null {
  let tz = 'UTC';
  let dtstart: { y: number; m: number; d: number; h: number; mi: number; wd: number } | null = null;
  let rule = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^DTSTART/i.test(line)) {
      const tzid = /TZID=([^:;]+)/i.exec(line)?.[1];
      if (tzid) tz = tzid;
      const stamp = /:(\d{8})(?:T(\d{2})(\d{2}))?/.exec(line);
      if (stamp) {
        const [, ymd, hh, mm] = stamp;
        const day = new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8))));
        dtstart = { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), h: Number(hh ?? 0), mi: Number(mm ?? 0), wd: day.getUTCDay() };
      }
    } else {
      rule = line.replace(/^RRULE:/i, '');
    }
  }
  if (!rule || !validTz(tz)) return null;
  const kv: Record<string, string> = {};
  for (const part of rule.split(';')) {
    const [k, v] = part.split('=');
    if (k && v !== undefined) kv[k.trim().toUpperCase()] = v.trim();
  }
  const freq = kv.FREQ?.toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'HOURLY') return null;
  if (kv.INTERVAL !== undefined && kv.INTERVAL !== '1') return null;
  if (['COUNT', 'UNTIL', 'BYSETPOS', 'BYMONTH', 'BYYEARDAY', 'BYWEEKNO', 'BYSECOND'].some((k) => kv[k] !== undefined)) return null;
  const byDayRaw = kv.BYDAY
    ? kv.BYDAY.split(',')
        .map((d) => WEEKDAYS[d.trim().replace(/^[-+]?\d+/, '').toUpperCase()])
        .filter((n): n is number => n !== undefined)
    : null;
  const byDay = byDayRaw?.length ? [...new Set(byDayRaw)] : freq === 'WEEKLY' && dtstart ? [dtstart.wd] : null;
  const byMonthDay = numList(kv.BYMONTHDAY, 1, 31) ?? (freq === 'MONTHLY' && dtstart ? [dtstart.d] : null);
  return {
    tz,
    freq,
    byDay,
    byHour: numList(kv.BYHOUR, 0, 23) ?? [dtstart?.h ?? 0],
    byMinute: numList(kv.BYMINUTE, 0, 59) ?? [dtstart?.mi ?? 0],
    byMonthDay,
    start: dtstart ? zonedToUtc(dtstart.y, dtstart.m, dtstart.d, dtstart.h, dtstart.mi, tz) : 0,
  };
}

/** Epoch ms of the first occurrence strictly after `now`, or null if none within ~13 months. */
export function nextOccurrence(rec: Recurrence, now: number = Date.now()): number | null {
  const floor = Math.max(now, rec.start - 1);
  const start = wallClock(floor, rec.tz);
  const hours = rec.freq === 'HOURLY' ? Array.from({ length: 24 }, (_, i) => i) : rec.byHour;
  for (let offset = 0; offset < 400; offset++) {
    const day = new Date(Date.UTC(start.y, start.m - 1, start.d + offset));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    if (rec.byDay && !rec.byDay.includes(day.getUTCDay())) continue;
    if (rec.freq === 'MONTHLY' && rec.byMonthDay && !rec.byMonthDay.includes(d)) continue;
    for (const h of hours) {
      for (const mi of rec.byMinute) {
        const ts = zonedToUtc(y, m, d, h, mi, rec.tz);
        if (ts > floor) return ts;
      }
    }
  }
  return null;
}

/** Earliest next run across several RRULE texts; unparsable ones are skipped. */
export function nextRunOf(recurrences: string[], now: number = Date.now()): number | null {
  let best: number | null = null;
  for (const text of recurrences) {
    const rec = parseRecurrence(text);
    const ts = rec ? nextOccurrence(rec, now) : null;
    if (ts !== null && (best === null || ts < best)) best = ts;
  }
  return best;
}

/**
 * Compact "next run" text in the viewer's own time zone: `today 1:20 PM`,
 * `Tue 1:20 PM` within the week, else `Sep 22, 1:20 PM`. `tz` pins the zone for tests.
 */
export function formatNextRun(ts: number, now: number = Date.now(), tz?: string, locale = 'en-US'): string {
  const time = new Date(ts).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', timeZone: tz });
  // Calendar days in the viewer's zone (a local day is not always 24h around DST changes).
  const dayNumber = (t: number) => {
    const w = wallClock(t, tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
    return Date.UTC(w.y, w.m - 1, w.d) / 86_400_000;
  };
  const diff = dayNumber(ts) - dayNumber(now);
  if (diff === 0) return `today ${time}`;
  if (diff === 1) return `tomorrow ${time}`;
  if (ts - now < 6 * 86_400_000) return `${new Date(ts).toLocaleDateString(locale, { weekday: 'short', timeZone: tz })} ${time}`;
  return `${new Date(ts).toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: tz })}, ${time}`;
}
