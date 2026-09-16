import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatNextRun, nextOccurrence, nextRunOf, parseRecurrence } from '../src/rrule.js';

const LA_DAILY_1320 = 'DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=DAILY;BYHOUR=13;BYMINUTE=20';
const LA_DAILY_2120 = 'DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=DAILY;BYHOUR=21;BYMINUTE=20';

test('parseRecurrence reads the API form (DTSTART with TZID + RRULE line)', () => {
  const rec = parseRecurrence(LA_DAILY_1320);
  assert.deepEqual(rec, { tz: 'America/Los_Angeles', freq: 'DAILY', byDay: null, byHour: [13], byMinute: [20], byMonthDay: null, start: Date.UTC(1970, 0, 1, 8, 0) });
});

test('parseRecurrence reads a bare rule (UTC) and BYDAY lists; rejects junk', () => {
  const rec = parseRecurrence('FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=0');
  assert.deepEqual(rec, { tz: 'UTC', freq: 'WEEKLY', byDay: [1, 3], byHour: [9], byMinute: [0], byMonthDay: null, start: 0 });
  assert.equal(parseRecurrence('not a rule'), null);
  assert.equal(parseRecurrence('RRULE:FREQ=YEARLY'), null);
  assert.equal(parseRecurrence('DTSTART;TZID=Mars/Olympus:19700101T000000\nRRULE:FREQ=DAILY'), null);
});

test('parseRecurrence refuses rules it cannot evaluate exactly (INTERVAL > 1, COUNT, UNTIL) instead of guessing', () => {
  assert.equal(parseRecurrence('FREQ=DAILY;INTERVAL=2;BYHOUR=9'), null);
  assert.equal(parseRecurrence('FREQ=WEEKLY;COUNT=3;BYDAY=MO'), null);
  assert.equal(parseRecurrence('FREQ=DAILY;UNTIL=20270101T000000Z'), null);
  assert.ok(parseRecurrence('FREQ=DAILY;INTERVAL=1;BYHOUR=9'));
  assert.equal(nextRunOf(['FREQ=DAILY;INTERVAL=2;BYHOUR=9'], Date.UTC(2026, 8, 15)), null);
});

test('nextOccurrence never precedes DTSTART: a schedule starting next year starts next year', () => {
  const now = Date.UTC(2026, 8, 15, 0, 41);
  const daily = parseRecurrence('DTSTART;TZID=UTC:20270101T090000\nRRULE:FREQ=DAILY')!;
  assert.equal(daily.start, Date.UTC(2027, 0, 1, 9, 0));
  assert.equal(nextOccurrence(daily, now), Date.UTC(2027, 0, 1, 9, 0), 'the first run is DTSTART itself');
  const weekly = parseRecurrence('DTSTART;TZID=America/Los_Angeles:20270104T090000\nRRULE:FREQ=WEEKLY;BYDAY=WE')!;
  assert.equal(nextOccurrence(weekly, now), Date.UTC(2027, 0, 6, 17, 0), 'first Wednesday on/after a Monday DTSTART, 9:00 PST');
  // Once now is past DTSTART the bound is inert.
  assert.equal(nextOccurrence(daily, Date.UTC(2027, 5, 1, 12, 0)), Date.UTC(2027, 5, 2, 9, 0));
});

test('nextOccurrence: daily in Los Angeles, evaluated from a UTC instant (PDT = UTC-7)', () => {
  // 2026-09-15 00:41Z is Sep 14 17:41 PDT → next 13:20 PDT is Sep 15 13:20 PDT = 20:20Z.
  const now = Date.UTC(2026, 8, 15, 0, 41);
  const rec = parseRecurrence(LA_DAILY_1320)!;
  assert.equal(nextOccurrence(rec, now), Date.UTC(2026, 8, 15, 20, 20));
  // 21:20 PDT today is still ahead: Sep 15 04:20Z.
  assert.equal(nextOccurrence(parseRecurrence(LA_DAILY_2120)!, now), Date.UTC(2026, 8, 15, 4, 20));
});

test('nextOccurrence: weekly on Monday 9:00 LA; boundary is strictly after now', () => {
  const rec = parseRecurrence('DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0')!;
  const monday9 = Date.UTC(2026, 8, 21, 16, 0); // Mon Sep 21 2026 09:00 PDT
  assert.equal(nextOccurrence(rec, monday9 - 1), monday9);
  assert.equal(nextOccurrence(rec, monday9), monday9 + 7 * 86_400_000);
});

test('nextOccurrence follows DST: 13:20 LA is 20:20Z in PDT and 21:20Z after the November fallback', () => {
  const rec = parseRecurrence(LA_DAILY_1320)!;
  const beforeChange = Date.UTC(2026, 10, 1, 0, 0); // Nov 1 2026 00:00Z, DST ends 2am local that day
  assert.equal(nextOccurrence(rec, beforeChange), Date.UTC(2026, 10, 1, 21, 20)); // 13:20 PST = 21:20Z
  const late = Date.UTC(2026, 6, 1, 0, 0);
  assert.equal(nextOccurrence(rec, late), Date.UTC(2026, 6, 1, 20, 20)); // 13:20 PDT = 20:20Z
});

test('nextRunOf picks the earliest across triggers and skips unparsable ones', () => {
  const now = Date.UTC(2026, 8, 15, 0, 41);
  assert.equal(nextRunOf([LA_DAILY_1320, 'garbage', LA_DAILY_2120], now), Date.UTC(2026, 8, 15, 4, 20));
  assert.equal(nextRunOf(['garbage'], now), null);
  assert.equal(nextRunOf([], now), null);
});

test('formatNextRun renders in the viewer time zone: today / tomorrow / weekday / date', () => {
  const now = Date.UTC(2026, 8, 15, 0, 41); // Sep 14 17:41 PDT
  const tz = 'America/Los_Angeles';
  assert.equal(formatNextRun(Date.UTC(2026, 8, 15, 4, 20), now, tz), 'today 9:20 PM');
  assert.equal(formatNextRun(Date.UTC(2026, 8, 15, 20, 20), now, tz), 'tomorrow 1:20 PM');
  assert.equal(formatNextRun(Date.UTC(2026, 8, 18, 20, 20), now, tz), 'Fri 1:20 PM');
  assert.equal(formatNextRun(Date.UTC(2026, 8, 28, 16, 0), now, tz), 'Sep 28, 9:00 AM');
  // Same instant, different viewer: in Tokyo the 04:20Z run is already the next day, 1:20 PM.
  assert.equal(formatNextRun(Date.UTC(2026, 8, 15, 4, 20), now, 'Asia/Tokyo'), 'today 1:20 PM');
});

test('formatNextRun: "tomorrow" is the next calendar day in the viewer zone, even across the DST fallback', () => {
  const tz = 'America/Los_Angeles';
  // Nov 1 2026 00:30 PDT = 07:30Z; that local day is 25h long, so now+24h is still Nov 1 (23:30 PST).
  const now = Date.UTC(2026, 10, 1, 7, 30);
  const nov2 = Date.UTC(2026, 10, 2, 17, 20); // Nov 2 09:20 PST
  assert.equal(formatNextRun(nov2, now, tz), 'tomorrow 9:20 AM');
  assert.equal(formatNextRun(Date.UTC(2026, 10, 2, 7, 59), now, tz), 'today 11:59 PM');
  // Spring forward: Mar 8 2026 is 23h long; Mar 9 must still read as tomorrow, Mar 10 as a weekday.
  const spring = Date.UTC(2026, 2, 8, 8, 30); // Mar 8 00:30 PST
  assert.equal(formatNextRun(Date.UTC(2026, 2, 9, 16, 0), spring, tz), 'tomorrow 9:00 AM');
  assert.equal(formatNextRun(Date.UTC(2026, 2, 10, 16, 0), spring, tz), 'Tue 9:00 AM');
});
