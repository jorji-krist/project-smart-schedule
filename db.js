export const DEFAULT_DAYS = ["ორშაბათი", "სამშაბათი", "ოთხშაბათი", "ხუთშაბათი", "პარასკევი"];

export const W_SUBSTITUTE = 10;
export const W_OFF_PREFERRED = 15;
export const W_MOVED = 5;
export const W_EMPTY_DAY = 20;
export const W_REPEAT_IN_DAY = 8;
export const W_UNPLACED = 1000;

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

function makeResult(status, rows = [], unplaced = [], message = "", solverStatus = "") {
  return {
    status,
    rows,
    unplaced,
    message,
    solver_status: solverStatus,
  };
}

function defaultRng(seed = 1) {
  let state = (Number(seed) || 1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function solveSchedule(data = {}, disruption = null, baseSchedule = null, timeLimit = 10.0) {
  const disr = disruption || {};
  const days = Array.isArray(data.days) && data.days.length > 0 ? [...data.days] : [...DEFAULT_DAYS];
  const periods = Number(data.periods_per_day || 5);
  const classes = Array.isArray(data.classes) ? [...data.classes] : [];
  const teachers = Array.isArray(data.teachers) ? [...data.teachers] : [];
  const lessons = (Array.isArray(data.lessons) ? data.lessons : []).filter(
    (l) => classes.includes(l.class) && Number(l.count || 0) > 0
  );

  if (lessons.length === 0) {
    return makeResult("empty", [], [], "გაკვეთილები არ არის.", "EMPTY");
  }

  const dayIdx = Object.fromEntries(days.map((d, i) => [d, i]));
  const teacherById = Object.fromEntries(teachers.map((t) => [t.id, t]));
  const allowSub = disr.allow_substitutes !== undefined ? Boolean(disr.allow_substitutes) : true;

  const absent = new Set();
  for (const item of Array.isArray(disr.absences) ? disr.absences : []) {
    const tid = item?.teacher_id;
    if (!tid || !(tid in teacherById)) continue;
    const idxs = (Array.isArray(item?.days) ? item.days : [])
      .filter((d) => d in dayIdx)
      .map((d) => dayIdx[d]);
    const targetDays = idxs.length > 0 ? idxs : days.map((_, i) => i);
    for (const d of targetDays) {
      absent.add(`${tid}::${d}`);
    }
  }

  const lessonIds = new Set(lessons.map((l) => l.id));
  const baseSlots = new Map();
  for (const r of Array.isArray(baseSchedule) ? baseSchedule : []) {
    const lid = r?.lessonId;
    const dname = r?.day;
    if (lessonIds.has(lid) && dname in dayIdx) {
      const d = dayIdx[dname];
      const p = Number(r.period) - 1;
      if (!baseSlots.has(lid)) baseSlots.set(lid, new Set());
      baseSlots.get(lid).add(`${d}:${p}`);
    }
  }

  function eligible(lesson) {
    const orig = lesson.teacher_id;
    const out = [];
    if (orig && orig in teacherById) out.push(orig);
    if (allowSub) {
      const subj = norm(lesson.subject);
      for (const t of teachers) {
        if (t.id === orig) continue;
        const extra = new Set((Array.isArray(t.can_substitute) ? t.can_substitute : []).map(norm));
        if (norm(t.subject) === subj || extra.has(subj)) {
          out.push(t.id);
        }
      }
    }
    return out;
  }

  const deadline = Date.now() + Math.max(0.5, Number(timeLimit || 10.0)) * 1000;
  const rng = defaultRng(1);
  const eligByLesson = lessons.map((l) => eligible(l));

  const optionsByLesson = lessons.map((l, li) => {
    const elig = eligByLesson[li];
    const pref = new Set(
      (Array.isArray(l.preferred_days) ? l.preferred_days : [])
        .filter((d) => d in dayIdx)
        .map((d) => dayIdx[d])
    );
    const lid = l.id;
    const opts = [];

    for (let d = 0; d < days.length; d++) {
      for (const tid of elig) {
        if (absent.has(`${tid}::${d}`)) continue;
        for (let p = 0; p < periods; p++) {
          let cost = 0;
          if (tid !== l.teacher_id) cost += W_SUBSTITUTE;
          if (pref.size > 0 && !pref.has(d)) cost += W_OFF_PREFERRED;
          const bset = baseSlots.get(lid);
          if (bset && !bset.has(`${d}:${p}`)) cost += W_MOVED;
          opts.push({ li, d, p, tid, cost });
        }
      }
    }
    opts.sort((a, b) => a.cost - b.cost || a.d - b.d || a.p - b.p);
    return opts;
  });

  const units = [];
  lessons.forEach((l, li) => {
    const count = Math.max(0, Number(l.count || 0));
    const perDay = Math.max(1, Math.ceil(count / Math.max(1, days.length)));
    for (let uIdx = 0; uIdx < count; uIdx++) {
      units.push({ li, lesson: l, count, perDay });
    }
  });

  units.sort((a, b) => optionsByLesson[a.li].length - optionsByLesson[b.li].length);

  let bestAssignment = null;
  let bestScore = Infinity;
  let steps = 0;
  const maxSteps = 120000;

  function evaluateAssignment(chosen, missCounts) {
    let score = 0;
    const busyClassSlot = new Set();
    const busyTeacherSlot = new Set();
    const classDayPeriods = new Map();
    const lessonDayCount = new Map();

    for (const item of chosen) {
      const { li, d, p, tid, cost } = item;
      const cls = lessons[li].class;
      score += cost;
      busyClassSlot.add(`${cls}::${d}::${p}`);
      busyTeacherSlot.add(`${tid}::${d}::${p}`);

      const cKey = `${cls}::${d}`;
      if (!classDayPeriods.has(cKey)) classDayPeriods.set(cKey, new Set());
      classDayPeriods.get(cKey).add(p);

      const ldKey = `${li}::${d}`;
      lessonDayCount.set(ldKey, (lessonDayCount.get(ldKey) || 0) + 1);
    }

    for (const [ldKey, cnt] of lessonDayCount.entries()) {
      const li = Number(ldKey.split("::")[0]);
      const perDay = Math.max(1, Math.ceil(Number(lessons[li].count || 1) / Math.max(1, days.length)));
      if (cnt > perDay) {
        score += W_REPEAT_IN_DAY * (cnt - perDay);
      }
    }

    const activeClasses = Array.from(new Set(lessons.map((l) => l.class)));
    for (const c of activeClasses) {
      for (let d = 0; d < days.length; d++) {
        const pset = classDayPeriods.get(`${c}::${d}`) || new Set();
        if (!pset.has(0)) {
          score += W_EMPTY_DAY;
        }
        if (pset.size > 0) {
          const maxP = Math.max(...pset);
          for (let q = 0; q <= maxP; q++) {
            if (!pset.has(q)) {
              score += 500;
            }
          }
        }
      }
    }

    for (const m of missCounts) {
      score += W_UNPLACED * m;
    }

    return score;
  }

  for (let restart = 0; restart < 25; restart++) {
    if (Date.now() > deadline) break;
    const busyClassSlot = new Set();
    const busyTeacherSlot = new Set();
    const chosen = [];
    const missCounts = lessons.map((l) => Number(l.count || 0));
    const orderedUnits = [...units];
    if (restart > 0) {
      shuffleInPlace(orderedUnits, rng);
      orderedUnits.sort((a, b) => optionsByLesson[a.li].length - optionsByLesson[b.li].length);
    }

    for (const u of orderedUnits) {
      steps++;
      if (steps > maxSteps || Date.now() > deadline) break;
      const cls = u.lesson.class;
      const candidates = optionsByLesson[u.li].filter(
        (opt) =>
          !busyClassSlot.has(`${cls}::${opt.d}::${opt.p}`) &&
          !busyTeacherSlot.has(`${opt.tid}::${opt.d}::${opt.p}`)
      );

      if (candidates.length === 0) continue;

      const pick =
        restart === 0
          ? candidates[0]
          : candidates[Math.min(candidates.length - 1, Math.floor(rng() * Math.min(3, candidates.length)))];

      busyClassSlot.add(`${cls}::${pick.d}::${pick.p}`);
      busyTeacherSlot.add(`${pick.tid}::${pick.d}::${pick.p}`);
      chosen.push(pick);
      missCounts[u.li] = Math.max(0, missCounts[u.li] - 1);
    }

    const score = evaluateAssignment(chosen, missCounts);
    if (score < bestScore) {
      bestScore = score;
      bestAssignment = { chosen, missCounts };
    }
  }

  if (!bestAssignment) {
    return makeResult(
      "error",
      [],
      [],
      "ცხრილის აგება დროში ვერ მოხერხდა. სცადეთ ხელახლა.",
      "MODEL_INVALID"
    );
  }

  const rows = [];
  const placedCount = new Map();

  for (const item of bestAssignment.chosen) {
    const { li, d, p, tid } = item;
    const l = lessons[li];
    placedCount.set(li, (placedCount.get(li) || 0) + 1);

    const substitute = tid !== l.teacher_id;
    const bset = baseSlots.get(l.id);
    const moved = Boolean(bset && !bset.has(`${d}:${p}`));
    const orig = teacherById[l.teacher_id];

    let note = "ძირითადი";
    if (substitute) {
      note = `ჩანაცვლება (${orig ? orig.name : l.teacher_id})`;
    } else if (moved) {
      note = "გადატანილია";
    }

    rows.push({
      lessonId: l.id,
      day: days[d],
      period: p + 1,
      gradeName: l.class,
      subject: l.subject,
      teacherId: tid,
      teacher: teacherById[tid].name,
      isSubstitute: substitute,
      moved,
      note,
    });
  }

  rows.sort((a, b) => {
    const da = dayIdx[a.day] ?? 99;
    const db = dayIdx[b.day] ?? 99;
    if (da !== db) return da - db;
    if (a.period !== b.period) return a.period - b.period;
    return String(a.gradeName).localeCompare(String(b.gradeName));
  });

  const unplaced = [];
  lessons.forEach((l, li) => {
    const missing = Number(l.count) - (placedCount.get(li) || 0);
    if (missing <= 0) return;

    const elig = eligByLesson[li];
    let reason = "თავისუფალი სლოტი ვერ მოიძებნა (კლასი ან მასწავლებელი გადატვირთულია).";
    if (!elig || elig.length === 0) {
      reason = "ამ საგნის მასწავლებელი არ არის.";
    } else if (!optionsByLesson[li] || optionsByLesson[li].length === 0) {
      reason = "მასწავლებელი არმყოფია და ჩამნაცვლებელი ვერ მოიძებნა.";
    }

    unplaced.push({
      lessonId: l.id,
      gradeName: l.class,
      subject: l.subject,
      missing,
      reason,
    });
  });

  return makeResult(
    unplaced.length > 0 ? "partial" : "ok",
    rows,
    unplaced,
    unplaced.length > 0 ? "ზოგი გაკვეთილი ვერ განთავსდა." : "",
    "FEASIBLE"
  );
}

export function validateSchedule(rows = [], periodsPerDay = null, absences = []) {
  const problems = [];
  const teacherSlots = new Map();
  const classSlots = new Map();
  const classDayPeriods = new Map();

  const absent = new Set();
  const absentAll = new Set();

  for (const item of Array.isArray(absences) ? absences : []) {
    const tid = item?.teacher_id;
    const ds = Array.isArray(item?.days) ? item.days : [];
    if (ds.length === 0) {
      absentAll.add(tid);
    } else {
      for (const d of ds) {
        absent.add(`${tid}::${d}`);
      }
    }
  }

  for (const r of Array.isArray(rows) ? rows : []) {
    const tKey = `${r.teacherId}::${r.day}::${r.period}`;
    const cKey = `${r.gradeName}::${r.day}::${r.period}`;
    const cdKey = `${r.gradeName}::${r.day}`;

    if (!teacherSlots.has(tKey)) teacherSlots.set(tKey, []);
    teacherSlots.get(tKey).push(r);

    if (!classSlots.has(cKey)) classSlots.set(cKey, []);
    classSlots.get(cKey).push(r);

    if (!classDayPeriods.has(cdKey)) classDayPeriods.set(cdKey, new Set());
    classDayPeriods.get(cdKey).add(Number(r.period));

    if (periodsPerDay && Number(r.period) > Number(periodsPerDay)) {
      problems.push(`${r.gradeName}: №${r.period} სლოტი დღის ლიმიტს აღემატება.`);
    }
    if (absent.has(`${r.teacherId}::${r.day}`) || absentAll.has(r.teacherId)) {
      problems.push(`${r.teacher} არმყოფია, მაგრამ ${r.day} №${r.period} გაკვეთილი აქვს.`);
    }
  }

  for (const [, rs] of teacherSlots.entries()) {
    if (rs.length > 1) {
      problems.push(
        `${rs[0].teacher} ერთდროულად ორ კლასშია (${rs[0].day} №${rs[0].period}): ` +
          rs.map((r) => r.gradeName).join(", ")
      );
    }
  }

  for (const [key, rs] of classSlots.entries()) {
    if (rs.length > 1) {
      const [g, day, p] = key.split("::");
      problems.push(`${g} კლასს ერთდროულად ორი გაკვეთილი აქვს (${day} №${p}).`);
    }
  }

  for (const [key, ps] of classDayPeriods.entries()) {
    if (ps.size === 0) continue;
    const [g, day] = key.split("::");
    const maxP = Math.max(...ps);
    for (let i = 1; i <= maxP; i++) {
      if (!ps.has(i)) {
        problems.push(`${g}, ${day}: გაკვეთილებს შორის ცარიელი სლოტია.`);
        break;
      }
    }
  }

  return problems;
}