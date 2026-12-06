// Zero-dependency 5-field POSIX cron matcher + maintenance-window time helpers (hub local time).

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MACROS = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

function replaceNames(field, map) {
  return field.toLowerCase().replace(/[a-z]{3}/g, (m) => (m in map ? String(map[m]) : m));
}

function parseField(raw, min, max, { map, sunday7 = false } = {}) {
  const s = map ? replaceNames(raw, map) : raw;
  if (!s) throw new Error('empty cron field');
  const set = new Set();
  for (const part of s.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/([1-9]\d*))?$/.exec(part.trim());
    if (!m) throw new Error(`invalid cron token "${part}"`);
    const step = m[2] ? Number(m[2]) : 1;
    let lo = min, hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? a : b;
      const hiCap = sunday7 ? 7 : max;
      if (lo < min || hi > hiCap || lo > hi) throw new Error(`cron range out of bounds "${part}"`);
      if (b === undefined && m[2]) hi = max; // e.g. "5/15" -> 5..max step 15
    }
    for (let v = lo; v <= hi; v += step) set.add(sunday7 && v === 7 ? 0 : v);
  }
  if (!set.size) throw new Error('cron field matched nothing');
  return set;
}

export function parseCron(expr) {
  if (typeof expr !== 'string') throw new Error('cron must be a string');
  const trimmed = expr.trim().toLowerCase();
  const norm = MACROS[trimmed] || trimmed;
  const fields = norm.split(/\s+/);
  if (fields.length !== 5) throw new Error('cron must have 5 fields (min hour dom month dow)');
  return {
    min: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dom: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12, { map: MONTHS }),
    dow: parseField(fields[4], 0, 6, { map: DAYS, sunday7: true }),
    domWild: fields[2] === '*',
    dowWild: fields[4] === '*',
  };
}

export function isValidCron(expr) {
  try { parseCron(expr); return true; } catch { return false; }
}

export function matchesCron(parsedOrExpr, date) {
  const c = typeof parsedOrExpr === 'string' ? parseCron(parsedOrExpr) : parsedOrExpr;
  if (!c.min.has(date.getMinutes()) || !c.hour.has(date.getHours()) || !c.month.has(date.getMonth() + 1)) return false;
  const domOk = c.dom.has(date.getDate());
  const dowOk = c.dow.has(date.getDay());
  // Standard Vixie cron semantics: if both DOM and DOW are restricted (not '*'), either matching fires.
  if (!c.domWild && !c.dowWild) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Returns the latest minute-aligned epoch timestamp within [now - lookbackMin, now]
 * that matches `expr`, or null if none matched.
 */
export function recentCronSlot(expr, nowDate, lookbackMin = 60) {
  const c = parseCron(expr);
  const baseMs = Math.floor(nowDate.getTime() / 60_000) * 60_000;
  for (let i = 0; i <= lookbackMin; i++) {
    const slotMs = baseMs - i * 60_000;
    if (matchesCron(c, new Date(slotMs))) return slotMs;
  }
  return null;
}

export function hhmmToMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return h * 60 + m;
}

/** Checks whether `date` falls inside [startHHMM, endHHMM), supporting overnight spans (e.g. 23:00 -> 05:00). */
export function inTimeWindow(date, startHHMM, endHHMM) {
  const cur = date.getHours() * 60 + date.getMinutes();
  const start = hhmmToMinutes(startHHMM);
  const end = hhmmToMinutes(endHHMM);
  if (start === end) return true;
  return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}
