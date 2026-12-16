export const DEFAULT_DAYS = ["ორშაბათი", "სამშაბათი", "ოთხშაბათი", "ხუთშაბათი", "პარასკევი"];

export const W_SUBSTITUTE = 10;
export const W_OFF_PREFERRED = 15;
export const W_MOVED = 5;
export const W_EMPTY_DAY = 20;
export const W_REPEAT_IN_DAY = 8;
export const W_UNPLACED = 1000;

function normalizeText(value) {
  return String(value ?? "").trim().toLowerCase();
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

function createSeededRandom(seed = 1) {
  let state = (Number(seed) || 1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleArray(items, randomFn) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(randomFn() * (i + 1));
    const temp = items[i];
    items[i] = items[j];
    items[j] = temp;
  }
  return items;
}

function buildAbsenceSet(absences, days, dayIndexMap, teacherById) {
  const absent = new Set();
  for (const item of Array.isArray(absences) ? absences : []) {
    const teacherId = item?.teacher_id;
    if (!teacherId || !Object.hasOwn(teacherById, teacherId)) {
      continue;
    }
    const dayIndices = (Array.isArray(item?.days) ? item.days : [])
      .filter((dayName) => Object.hasOwn(dayIndexMap, dayName))
      .map((dayName) => dayIndexMap[dayName]);

    const targetDays = dayIndices.length > 0 ? dayIndices : days.map((_, idx) => idx);
    for (const dayIdx of targetDays) {
      absent.add(`${teacherId}::${dayIdx}`);
    }
  }
  return absent;
}

function buildBaseSlotsMap(baseSchedule, lessonIds, dayIndexMap) {
  const baseSlots = new Map();
  for (const row of Array.isArray(baseSchedule) ? baseSchedule : []) {
    const lessonId = row?.lessonId;
    const dayName = row?.day;
    if (typeof lessonId === "string" && lessonIds.has(lessonId) && typeof dayName === "string" && Object.hasOwn(dayIndexMap, dayName)) {
      const dayIdx = dayIndexMap[dayName];
      const periodIdx = Number(row?.period) - 1;
      if (Number.isInteger(periodIdx) && periodIdx >= 0) {
        if (!baseSlots.has(lessonId)) {
          baseSlots.set(lessonId, new Set());
        }
        baseSlots.get(lessonId).add(`${dayIdx}:${periodIdx}`);
      }
    }
  }
  return baseSlots;
}

function getEligibleTeachers(lesson, teachers, teacherById, allowSubstitutes) {
  const originalTeacherId = lesson?.teacher_id;
  const eligible = [];

  if (typeof originalTeacherId === "string" && Object.hasOwn(teacherById, originalTeacherId)) {
    eligible.push(originalTeacherId);
  }

  if (allowSubstitutes) {
    const targetSubject = normalizeText(lesson?.subject);
    for (const teacher of teachers) {
      if (!teacher?.id || teacher.id === originalTeacherId) {
        continue;
      }
      const extraSubjects = new Set(
        (Array.isArray(teacher.can_substitute) ? teacher.can_substitute : []).map(normalizeText)
      );
      if (normalizeText(teacher.subject) === targetSubject || extraSubjects.has(targetSubject)) {
        eligible.push(teacher.id);
      }
    }
  }

  return eligible;
}

function scoreCandidateSolution(chosen, missCounts, lessons, days, dayCount) {
  let score = 0;
  const busyClassSlot = new Set();
  const busyTeacherSlot = new Set();
  const classDayPeriods = new Map();
  const lessonDayCount = new Map();

  for (const item of chosen) {
    const { lessonIndex, dayIdx, periodIdx, teacherId, cost } = item;
    const className = lessons[lessonIndex].class;

    score += cost;
    busyClassSlot.add(`${className}::${dayIdx}::${periodIdx}`);
    busyTeacherSlot.add(`${teacherId}::${dayIdx}::${periodIdx}`);

    const classDayKey = `${className}::${dayIdx}`;
    if (!classDayPeriods.has(classDayKey)) {
      classDayPeriods.set(classDayKey, new Set());
    }
    classDayPeriods.get(classDayKey).add(periodIdx);

    const lessonDayKey = `${lessonIndex}::${dayIdx}`;
    lessonDayCount.set(lessonDayKey, (lessonDayCount.get(lessonDayKey) || 0) + 1);
  }

  for (const [lessonDayKey, countInDay] of lessonDayCount.entries()) {
    const lessonIndex = Number(lessonDayKey.split("::")[0]);
    const lessonCount = Math.max(1, Number(lessons[lessonIndex].count || 1));
    const perDayLimit = Math.max(1, Math.ceil(lessonCount / dayCount));
    if (countInDay > perDayLimit) {
      score += W_REPEAT_IN_DAY * (countInDay - perDayLimit);
    }
  }

  const activeClasses = Array.from(new Set(lessons.map((lesson) => lesson.class)));
  for (const className of activeClasses) {
    for (let dayIdx = 0; dayIdx < days.length; dayIdx++) {
      const periodsSet = classDayPeriods.get(`${className}::${dayIdx}`) || new Set();
      if (!periodsSet.has(0)) {
        score += W_EMPTY_DAY;
      }
      if (periodsSet.size > 0) {
        const maxPeriod = Math.max(...periodsSet);
        for (let p = 0; p <= maxPeriod; p++) {
          if (!periodsSet.has(p)) {
            score += 500;
          }
        }
      }
    }
  }

  for (const missingCount of missCounts) {
    score += W_UNPLACED * missingCount;
  }

  return score;
}

export function solveSchedule(data = {}, disruption = null, baseSchedule = null, timeLimit = 10.0) {
  const disruptionConfig = disruption || {};
  const days = Array.isArray(data.days) && data.days.length > 0 ? [...data.days] : [...DEFAULT_DAYS];
  const periodsPerDay = Math.max(1, Number(data.periods_per_day || 5));
  const classes = Array.isArray(data.classes) ? [...data.classes] : [];
  const teachers = Array.isArray(data.teachers) ? [...data.teachers] : [];
  const lessons = (Array.isArray(data.lessons) ? data.lessons : []).filter(
    (lesson) => classes.includes(lesson?.class) && Number(lesson?.count || 0) > 0
  );

  if (lessons.length === 0) {
    return makeResult("empty", [], [], "გაკვეთილები არ არის.", "EMPTY");
  }

  const dayIndexMap = Object.fromEntries(days.map((dayName, idx) => [dayName, idx]));
  const teacherById = Object.fromEntries(
    teachers.filter((teacher) => teacher?.id).map((teacher) => [teacher.id, teacher])
  );
  const allowSubstitutes =
    disruptionConfig.allow_substitutes !== undefined
      ? Boolean(disruptionConfig.allow_substitutes)
      : true;

  const absent = buildAbsenceSet(disruptionConfig.absences, days, dayIndexMap, teacherById);
  const lessonIds = new Set(lessons.map((lesson) => lesson.id));
  const baseSlots = buildBaseSlotsMap(baseSchedule, lessonIds, dayIndexMap);

  const eligibleByLesson = lessons.map((lesson) =>
    getEligibleTeachers(lesson, teachers, teacherById, allowSubstitutes)
  );

  const optionsByLesson = lessons.map((lesson, lessonIndex) => {
    const eligibleTeachers = eligibleByLesson[lessonIndex];
    const preferredDays = new Set(
      (Array.isArray(lesson.preferred_days) ? lesson.preferred_days : [])
        .filter((dayName) => Object.hasOwn(dayIndexMap, dayName))
        .map((dayName) => dayIndexMap[dayName])
    );
    const options = [];

    for (let dayIdx = 0; dayIdx < days.length; dayIdx++) {
      for (const teacherId of eligibleTeachers) {
        if (absent.has(`${teacherId}::${dayIdx}`)) {
          continue;
        }
        for (let periodIdx = 0; periodIdx < periodsPerDay; periodIdx++) {
          let cost = 0;
          if (teacherId !== lesson.teacher_id) {
            cost += W_SUBSTITUTE;
          }
          if (preferredDays.size > 0 && !preferredDays.has(dayIdx)) {
            cost += W_OFF_PREFERRED;
          }
          const lessonBaseSlots = baseSlots.get(lesson.id);
          if (lessonBaseSlots && !lessonBaseSlots.has(`${dayIdx}:${periodIdx}`)) {
            cost += W_MOVED;
          }
          options.push({
            lessonIndex,
            dayIdx,
            periodIdx,
            teacherId,
            cost,
          });
        }
      }
    }

    options.sort(
      (a, b) => a.cost - b.cost || a.dayIdx - b.dayIdx || a.periodIdx - b.periodIdx
    );
    return options;
  });

  const units = [];
  lessons.forEach((lesson, lessonIndex) => {
    const count = Math.max(0, Number(lesson.count || 0));
    for (let idx = 0; idx < count; idx++) {
      units.push({ lessonIndex, lesson });
    }
  });
  units.sort((a, b) => optionsByLesson[a.lessonIndex].length - optionsByLesson[b.lessonIndex].length);

  const safeTimeLimit = Math.max(0.5, Number(timeLimit || 10.0));
  const deadline = Date.now() + safeTimeLimit * 1000;
  const randomFn = createSeededRandom(1);

  let bestSolution = null;
  let bestScore = Infinity;
  let steps = 0;
  const maxSteps = 120000;
  const maxRestarts = 25;

  for (let restart = 0; restart < maxRestarts; restart++) {
    if (Date.now() > deadline) {
      break;
    }

    const busyClassSlot = new Set();
    const busyTeacherSlot = new Set();
    const chosen = [];
    const missCounts = lessons.map((lesson) => Number(lesson.count || 0));
    const orderedUnits = [...units];

    if (restart > 0) {
      shuffleArray(orderedUnits, randomFn);
      orderedUnits.sort(
        (a, b) => optionsByLesson[a.lessonIndex].length - optionsByLesson[b.lessonIndex].length
      );
    }

    for (const unit of orderedUnits) {
      steps += 1;
      if (steps > maxSteps || Date.now() > deadline) {
        break;
      }

      const className = unit.lesson.class;
      const candidates = optionsByLesson[unit.lessonIndex].filter(
        (opt) =>
          !busyClassSlot.has(`${className}::${opt.dayIdx}::${opt.periodIdx}`) &&
          !busyTeacherSlot.has(`${opt.teacherId}::${opt.dayIdx}::${opt.periodIdx}`)
      );

      if (candidates.length === 0) {
        continue;
      }

      const pickIndex =
        restart === 0
          ? 0
          : Math.min(
              candidates.length - 1,
              Math.floor(randomFn() * Math.min(3, candidates.length))
            );
      const selected = candidates[pickIndex];

      busyClassSlot.add(`${className}::${selected.dayIdx}::${selected.periodIdx}`);
      busyTeacherSlot.add(`${selected.teacherId}::${selected.dayIdx}::${selected.periodIdx}`);
      chosen.push(selected);
      missCounts[unit.lessonIndex] = Math.max(0, missCounts[unit.lessonIndex] - 1);
    }

    const candidateScore = scoreCandidateSolution(
      chosen,
      missCounts,
      lessons,
      days,
      Math.max(1, days.length)
    );
    if (candidateScore < bestScore) {
      bestScore = candidateScore;
      bestSolution = { chosen, missCounts };
    }
  }

  if (!bestSolution) {
    return makeResult(
      "error",
      [],
      [],
      "ცხრილის აგება დროში ვერ მოხერხდა. სცადეთ ხელახლა.",
      "MODEL_INVALID"
    );
  }

  const rows = [];
  const placedCounts = new Map();

  for (const item of bestSolution.chosen) {
    const { lessonIndex, dayIdx, periodIdx, teacherId } = item;
    const lesson = lessons[lessonIndex];
    placedCounts.set(lessonIndex, (placedCounts.get(lessonIndex) || 0) + 1);

    const isSubstitute = teacherId !== lesson.teacher_id;
    const lessonBaseSlots = baseSlots.get(lesson.id);
    const moved = Boolean(lessonBaseSlots && !lessonBaseSlots.has(`${dayIdx}:${periodIdx}`));
    const originalTeacher = teacherById[lesson.teacher_id];

    let note = "ძირითადი";
    if (isSubstitute) {
      note = `ჩანაცვლება (${originalTeacher ? originalTeacher.name : lesson.teacher_id})`;
    } else if (moved) {
      note = "გადატანილია";
    }

    rows.push({
      lessonId: lesson.id,
      day: days[dayIdx],
      period: periodIdx + 1,
      gradeName: lesson.class,
      subject: lesson.subject,
      teacherId,
      teacher: teacherById[teacherId].name,
      isSubstitute,
      moved,
      note,
    });
  }

  rows.sort((a, b) => {
    const dayDiff = (dayIndexMap[a.day] ?? 99) - (dayIndexMap[b.day] ?? 99);
    if (dayDiff !== 0) {
      return dayDiff;
    }
    if (a.period !== b.period) {
      return a.period - b.period;
    }
    return String(a.gradeName).localeCompare(String(b.gradeName));
  });

  const unplaced = [];
  lessons.forEach((lesson, lessonIndex) => {
    const missing = Number(lesson.count) - (placedCounts.get(lessonIndex) || 0);
    if (missing <= 0) {
      return;
    }

    const eligibleTeachers = eligibleByLesson[lessonIndex];
    let reason = "თავისუფალი სლოტი ვერ მოიძებნა (კლასი ან მასწავლებელი გადატვირთულია).";
    if (!eligibleTeachers || eligibleTeachers.length === 0) {
      reason = "ამ საგნის მასწავლებელი არ არის.";
    } else if (!optionsByLesson[lessonIndex] || optionsByLesson[lessonIndex].length === 0) {
      reason = "მასწავლებელი არმყოფია და ჩამნაცვლებელი ვერ მოიძებნა.";
    }

    unplaced.push({
      lessonId: lesson.id,
      gradeName: lesson.class,
      subject: lesson.subject,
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

  const absentTeacherDay = new Set();
  const absentAllDays = new Set();

  for (const item of Array.isArray(absences) ? absences : []) {
    const teacherId = item?.teacher_id;
    if (!teacherId) {
      continue;
    }
    const dayList = Array.isArray(item?.days) ? item.days : [];
    if (dayList.length === 0) {
      absentAllDays.add(teacherId);
    } else {
      for (const dayName of dayList) {
        absentTeacherDay.add(`${teacherId}::${dayName}`);
      }
    }
  }

  for (const row of Array.isArray(rows) ? rows : []) {
    const periodNum = Number(row.period);
    const teacherSlotKey = `${row.teacherId}::${row.day}::${periodNum}`;
    const classSlotKey = `${row.gradeName}::${row.day}::${periodNum}`;
    const classDayKey = `${row.gradeName}::${row.day}`;

    if (!teacherSlots.has(teacherSlotKey)) {
      teacherSlots.set(teacherSlotKey, []);
    }
    teacherSlots.get(teacherSlotKey).push(row);

    if (!classSlots.has(classSlotKey)) {
      classSlots.set(classSlotKey, []);
    }
    classSlots.get(classSlotKey).push(row);

    if (!classDayPeriods.has(classDayKey)) {
      classDayPeriods.set(classDayKey, new Set());
    }
    classDayPeriods.get(classDayKey).add(periodNum);

    if (periodsPerDay && periodNum > Number(periodsPerDay)) {
      problems.push(`${row.gradeName}: №${periodNum} სლოტი დღის ლიმიტს აღემატება.`);
    }
    if (absentTeacherDay.has(`${row.teacherId}::${row.day}`) || absentAllDays.has(row.teacherId)) {
      problems.push(`${row.teacher} არმყოფია, მაგრამ ${row.day} №${periodNum} გაკვეთილი აქვს.`);
    }
  }

  for (const [, slotRows] of teacherSlots.entries()) {
    if (slotRows.length > 1) {
      const first = slotRows[0];
      problems.push(
        `${first.teacher} ერთდროულად ორ კლასშია (${first.day} №${first.period}): ` +
          slotRows.map((r) => r.gradeName).join(", ")
      );
    }
  }

  for (const [slotKey, slotRows] of classSlots.entries()) {
    if (slotRows.length > 1) {
      const [gradeName, dayName, periodStr] = slotKey.split("::");
      problems.push(`${gradeName} კლასს ერთდროულად ორი გაკვეთილი აქვს (${dayName} №${periodStr}).`);
    }
  }

  for (const [classDayKey, periodsSet] of classDayPeriods.entries()) {
    if (periodsSet.size === 0) {
      continue;
    }
    const [gradeName, dayName] = classDayKey.split("::");
    const maxPeriod = Math.max(...periodsSet);
    for (let p = 1; p <= maxPeriod; p++) {
      if (!periodsSet.has(p)) {
        problems.push(`${gradeName}, ${dayName}: გაკვეთილებს შორის ცარიელი სლოტია.`);
        break;
      }
    }
  }

  return problems;
}