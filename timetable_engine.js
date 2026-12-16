export const DAY_ORDER = ["ორშაბათი", "სამშაბათი", "ოთხშაბათი", "ხუთშაბათი", "პარასკევი"];
export const PERIODS_PER_DAY = 7;
export const NODE_LIMIT = 6000;

const ROMAN = {
  xii: 12,
  xi: 11,
  x: 10,
  ix: 9,
  viii: 8,
  vii: 7,
  vi: 6,
  v: 5,
  iv: 4,
  iii: 3,
  ii: 2,
  i: 1,
};

export class ScheduleError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScheduleError";
  }
}

class SearchFail extends Error {
  constructor() {
    super("SearchFail");
    this.name = "SearchFail";
  }
}

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

export function _class_sort_key(name) {
  const s = norm(name);
  const romanEntries = Object.entries(ROMAN).sort((a, b) => b[0].length - a[0].length);
  for (const [r, val] of romanEntries) {
    if (s === r || (s.startsWith(r) && !/[a-z0-9]/i.test(s[r.length]))) {
      return [0, val, s.slice(r.length).trim()];
    }
  }
  let i = 0;
  while (i < s.length && /\d/.test(s[i])) {
    i++;
  }
  if (i > 0) {
    return [0, Number(s.slice(0, i)), s.slice(i).trim()];
  }
  return [1, 999, s];
}

function compareClassKeys(a, b) {
  const ka = _class_sort_key(a);
  const kb = _class_sort_key(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const va = ka[i] ?? 0;
    const vb = kb[i] ?? 0;
    if (va === vb) continue;
    if (typeof va === "number" && typeof vb === "number") return va - vb;
    return String(va).localeCompare(String(vb));
  }
  return 0;
}

function seededRng(seed = 7) {
  let state = (Number(seed) || 7) >>> 0;
  const nextFloat = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: nextFloat,
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(nextFloat() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    },
  };
}

export function parse_extra_text(text, teachers = [], days = DAY_ORDER) {
  const t = norm(text);
  if (!t) return [];
  const foundDays = (days || []).filter((d) => t.includes(d.slice(0, -1).toLowerCase()));
  const found = [];
  for (const tc of teachers || []) {
    for (const tok of norm(tc.name).split(/\s+/)) {
      if (tok.length >= 4 && t.includes(tok.slice(0, Math.max(3, tok.length - 2)))) {
        found.push(tc.id);
        break;
      }
    }
  }
  return found.map((tid) => ({ teacher_id: tid, days: foundDays }));
}

export function normalize_absences(absences = [], teachers = {}, days = DAY_ORDER) {
  const out = new Map();
  for (const a of Array.isArray(absences) ? absences : []) {
    const tid = a?.teacher_id;
    if (!tid || !(tid in teachers)) continue;
    const rawDays = Array.isArray(a?.days) ? a.days.filter((d) => days.includes(d)) : [];
    const ds = rawDays.length > 0 ? new Set(rawDays) : new Set(days);
    if (!out.has(tid)) out.set(tid, new Set());
    for (const d of ds) out.get(tid).add(d);
  }
  return out;
}

export function build_schedule(school, absences = null, seed = 7, attempts = 600) {
  const weekdays = Array.isArray(school?.weekdays) && school.weekdays.length > 0 ? school.weekdays : DAY_ORDER;
  const days = DAY_ORDER.filter((d) => weekdays.includes(d));
  if (days.length === 0) {
    throw new ScheduleError("აირჩიეთ მინიმუმ ერთი სამუშაო დღე.");
  }

  const teachers = Object.fromEntries((school?.teachers || []).map((t) => [t.id, t]));
  let lessons = Array.isArray(school?.lessons) ? [...school.lessons] : [];

  if (lessons.length === 0 && Array.isArray(school?.schedule) && school.schedule.length > 0) {
    const grouped = new Map();
    school.schedule.forEach((r, idx) => {
      const key = `${r.gradeName ?? ""}||${r.subject ?? ""}||${r.teacherId ?? ""}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          id: r.lessonId || `auto_${idx}`,
          gradeName: r.gradeName,
          subject: r.subject,
          teacherId: r.teacherId,
          count: 0,
          preferredDays: [],
        });
      }
      grouped.get(key).count += 1;
    });
    lessons = Array.from(grouped.values());
  }

  if (lessons.length === 0) {
    throw new ScheduleError("ჯერ დაამატეთ გაკვეთილები.");
  }

  const absent = normalize_absences(absences, teachers, days);
  const P = PERIODS_PER_DAY;

  const units = [];
  const perGrade = new Map();

  for (const l of lessons) {
    const pref = new Set((Array.isArray(l.preferredDays) ? l.preferredDays : []).filter((d) => days.includes(d)));
    const cnt = Number(l.count ?? 1);
    for (let i = 0; i < cnt; i++) {
      units.push({
        lid: l.id,
        grade: l.gradeName,
        subject: l.subject,
        orig: l.teacherId,
        pref,
      });
    }
    perGrade.set(l.gradeName, (perGrade.get(l.gradeName) || 0) + cnt);
  }

  const grades = Array.from(perGrade.keys()).sort(compareClassKeys);
  for (const [g, n] of perGrade.entries()) {
    if (n > days.length * P) {
      throw new ScheduleError(
        `${g} კლასს ${n} გაკვეთილი აქვს, ხოლო ${days.length} დღეში მაქსიმუმ ${days.length * P} ეტევა.`
      );
    }
  }

  const byGrade = new Map();
  for (const u of units) {
    if (!byGrade.has(u.grade)) byGrade.set(u.grade, []);
    byGrade.get(u.grade).push(u);
  }

  function isAbsent(tid, day) {
    const set = absent.get(tid);
    return Boolean(set && set.has(day));
  }

  function candidates(u, day, rng, relax) {
    const orig = u.orig;
    const origOk = Boolean(orig && orig in teachers && !isAbsent(orig, day));
    if (origOk && !relax) {
      return [orig];
    }
    const pool = Object.keys(teachers).filter((t) => t !== orig && !isAbsent(t, day));
    const same = pool.filter((t) => norm(teachers[t].subject) === norm(u.subject));
    const other = pool.filter((t) => !same.includes(t));
    rng.shuffle(same);
    rng.shuffle(other);
    return [...(origOk ? [orig] : []), ...same, ...other];
  }

  function attempt(rng, relax) {
    const dayUnits = {};
    for (const g of grades) {
      dayUnits[g] = {};
      for (const d of days) dayUnits[g][d] = [];
    }
    const tDay = new Map();

    for (const g of grades) {
      const us = [...(byGrade.get(g) || [])];
      rng.shuffle(us);
      us.sort((a, b) => (a.pref.size || days.length) - (b.pref.size || days.length));
      const load = Object.fromEntries(days.map((d) => [d, 0]));
      const seen = new Map();

      for (const u of us) {
        const allowed = u.pref.size > 0 ? u.pref : new Set(days);
        const opts = days.filter(
          (d) => allowed.has(d) && load[d] < P && candidates(u, d, rng, true).length > 0
        );
        if (opts.length === 0) return null;

        const scoreDay = (d) => {
          const origOk = Boolean(u.orig && u.orig in teachers && !isAbsent(u.orig, d));
          const seenCnt = seen.get(`${u.lid}::${d}`) || 0;
          const tCnt = tDay.get(`${u.orig}::${d}`) || 0;
          return seenCnt * 3 + load[d] + (origOk ? 0 : 2.5) + 0.35 * tCnt + rng.random() * 0.9;
        };

        let bestD = opts[0];
        let bestS = scoreDay(bestD);
        for (const d of opts.slice(1)) {
          const s = scoreDay(d);
          if (s < bestS) {
            bestS = s;
            bestD = d;
          }
        }

        dayUnits[g][bestD].push(u);
        load[bestD] += 1;
        seen.set(`${u.lid}::${bestD}`, (seen.get(`${u.lid}::${bestD}`) || 0) + 1);
        if (u.orig && u.orig in teachers && !isAbsent(u.orig, bestD)) {
          tDay.set(`${u.orig}::${bestD}`, (tDay.get(`${u.orig}::${bestD}`) || 0) + 1);
        }
      }
    }

    const rows = [];
    for (const d of days) {
      const glist = grades.filter((g) => dayUnits[g][d].length > 0);
      if (glist.length === 0) continue;
      rng.shuffle(glist);

      const K = Object.fromEntries(glist.map((g) => [g, dayUnits[g][d].length]));
      const maxk = Math.max(...Object.values(K));
      const remaining = Object.fromEntries(glist.map((g) => [g, [...dayUnits[g][d]]]));
      const candCache = new WeakMap();
      const placed = new Map();
      let nodes = 0;

      const ucands = (u) => {
        if (!candCache.has(u)) {
          candCache.set(u, candidates(u, d, rng, relax));
        }
        return candCache.get(u);
      };

      const placeGrade = (p, active, idx, busy) => {
        nodes += 1;
        if (nodes > NODE_LIMIT) throw new SearchFail();
        if (idx === active.length) return placeSlot(p + 1);

        const g = active[idx];
        const tried = new Set();
        for (const u of [...remaining[g]]) {
          if (tried.has(u.lid)) continue;
          tried.add(u.lid);
          for (const tid of ucands(u)) {
            if (busy.has(tid)) continue;
            const rIdx = remaining[g].indexOf(u);
            if (rIdx >= 0) remaining[g].splice(rIdx, 1);
            placed.set(`${g}::${p}`, { u, tid });
            busy.add(tid);

            if (placeGrade(p, active, idx + 1, busy)) return true;

            busy.delete(tid);
            placed.delete(`${g}::${p}`);
            remaining[g].push(u);
          }
        }
        return false;
      };

      const placeSlot = (p) => {
        if (p > maxk) return true;
        const active = glist.filter((g) => K[g] >= p);
        return placeGrade(p, active, 0, new Set());
      };

      let ok = false;
      try {
        ok = placeSlot(1);
      } catch (err) {
        if (err instanceof SearchFail) {
          ok = false;
        } else {
          throw err;
        }
      }
      if (!ok) return null;

      for (const [key, { u, tid }] of placed.entries()) {
        const [g, pStr] = key.split("::");
        const p = Number(pStr);
        const origT = teachers[u.orig];
        const sub = tid !== u.orig;
        rows.push({
          day: d,
          period: p,
          gradeName: g,
          subject: u.subject,
          lessonId: u.lid,
          teacherId: tid,
          teacher: teachers[tid].name,
          isSubstitute: sub,
          note: sub ? `ჩანაცვლება (${origT ? origT.name : "—"})` : "ძირითადი",
        });
      }
    }

    return rows;
  }

  const rng = seededRng(seed);
  for (let i = 0; i < attempts; i++) {
    const rows = attempt(rng, i >= Math.floor(attempts / 3));
    if (rows !== null) {
      const order = Object.fromEntries(DAY_ORDER.map((d, k) => [d, k]));
      rows.sort((a, b) => {
        const da = order[a.day] ?? 99;
        const db = order[b.day] ?? 99;
        if (da !== db) return da - db;
        if (a.period !== b.period) return a.period - b.period;
        return compareClassKeys(a.gradeName, b.gradeName);
      });
      return rows;
    }
  }

  throw new ScheduleError(
    "ცხრილის შედგენა ვერ მოხერხდა: მასწავლებლების რაოდენობა ან დღეები არ ჰყოფნის გაკვეთილებს " +
      "(სცადეთ მეტი მასწავლებელი, მეტი დღე ან ნაკლები არმყოფი)."
  );
}

export function validate_schedule(school, rows = [], absences = null) {
  const issues = [];
  const weekdays = Array.isArray(school?.weekdays) && school.weekdays.length > 0 ? school.weekdays : DAY_ORDER;
  const days = DAY_ORDER.filter((d) => weekdays.includes(d));
  const teachers = Object.fromEntries((school?.teachers || []).map((t) => [t.id, t]));
  const absent = normalize_absences(absences, teachers, days);

  const tSeen = new Set();
  const gSeen = new Set();
  const perGd = new Map();
  const count = new Map();

  for (const r of Array.isArray(rows) ? rows : []) {
    const tk = `${r.day}::${r.period}::${r.teacherId}`;
    const gk = `${r.day}::${r.period}::${r.gradeName}`;
    if (tSeen.has(tk)) {
      issues.push(`${r.teacher} ერთდროულად ორ კლასშია (${r.day}, №${r.period})`);
    }
    if (gSeen.has(gk)) {
      issues.push(`${r.gradeName} კლასს ერთ დროს ორი გაკვეთილი აქვს (${r.day}, №${r.period})`);
    }
    tSeen.add(tk);
    gSeen.add(gk);

    const gdKey = `${r.gradeName}::${r.day}`;
    if (!perGd.has(gdKey)) perGd.set(gdKey, []);
    perGd.get(gdKey).push(Number(r.period));

    const lid = r.lessonId;
    count.set(lid, (count.get(lid) || 0) + 1);

    const absentDays = absent.get(r.teacherId);
    if (absentDays && absentDays.has(r.day)) {
      issues.push(`${r.teacher} არმყოფია, მაგრამ ცხრილშია (${r.day})`);
    }
    if (Number(r.period) > PERIODS_PER_DAY) {
      issues.push(`${r.gradeName}: გაკვეთილი №${r.period} ზღვარს სცდება`);
    }
  }

  for (const [gdKey, ps] of perGd.entries()) {
    const [g, d] = gdKey.split("::");
    const sorted = [...ps].sort((a, b) => a - b);
    const expected = Array.from({ length: sorted.length }, (_, idx) => idx + 1);
    if (JSON.stringify(sorted) !== JSON.stringify(expected)) {
      issues.push(`${g} კლასს ${d} დღეს აქვს ცარიელი გაკვეთილი (ფანჯარა)`);
    }
  }

  for (const l of Array.isArray(school?.lessons) ? school.lessons : []) {
    const placed = count.get(l.id) || 0;
    const expected = Number(l.count ?? 1);
    if (placed !== expected) {
      issues.push(`${l.gradeName} — ${l.subject}: განთავსებულია ${placed} / ${expected}`);
    }
  }

  return { ok: issues.length === 0, issues };
}