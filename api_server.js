import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import session from "express-session";
import cors from "cors";
import nodemailer from "nodemailer";

import {
  ScheduleError,
  _class_sort_key,
  build_schedule,
  parse_extra_text,
  validate_schedule,
} from "./timetable_engine.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BASE_DIR = __dirname;
export const ROOT_DIR = path.dirname(BASE_DIR);
export const APP_DB_PATH = path.join(BASE_DIR, "smart_schedule_app.db");

for (const envCandidate of [path.join(BASE_DIR, ".env"), path.join(ROOT_DIR, ".env")]) {
  if (fs.existsSync(envCandidate)) {
    for (const rawLine of fs.readFileSync(envCandidate, "utf-8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line && !line.startsWith("#") && line.includes("=")) {
        const idx = line.indexOf("=");
        const k = line.slice(0, idx).trim();
        let v = line.slice(idx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (!(k in process.env)) {
          process.env[k] = v;
        }
      }
    }
  }
}

export const DEFAULT_DAYS = ["ორშაბათი", "სამშაბათი", "ოთხშაბათი", "ხუთშაბათი", "პარასკევი"];
export const DEFAULT_PERIODS = [1, 2, 3, 4, 5, 6, 7];

export const PLANS = {
  free: {
    id: "free",
    name: "Free",
    price_gel: 0,
    max_classes: 999999,
    max_teachers: 999999,
    features: ["3 გადანაცვლების უფლება"],
  },
  pro: {
    id: "pro",
    name: "Pro",
    price_gel: 50,
    max_classes: 999999,
    max_teachers: 999999,
    features: [
      "ულიმიტო კლასები",
      "ულიმიტო მასწავლებლები",
      "დინამიკური გადანაცვლება და ჩანაცვლება ულიმიტოდ",
    ],
  },
};

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(storedHash, password) {
  if (!storedHash || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, originalHex] = parts;
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

export function getConn() {
  const conn = new DatabaseSync(APP_DB_PATH);
  conn.exec("PRAGMA foreign_keys = ON;");
  return conn;
}

function withDb(fn) {
  const conn = getConn();
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

export function initDb() {
  withDb((conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        school_title TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        plan_id TEXT NOT NULL DEFAULT 'free',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        plan_id TEXT NOT NULL,
        amount_gel INTEGER NOT NULL,
        card_last4 TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users (id)
      );

      CREATE TABLE IF NOT EXISTS contact_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        school_id INTEGER PRIMARY KEY,
        rows_json TEXT NOT NULL,
        signature TEXT NOT NULL,
        absences_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (school_id) REFERENCES user_schools (id)
      );

      CREATE TABLE IF NOT EXISTS user_schools (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        city TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 0,
        weekdays_csv TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users (id)
      );

      CREATE TABLE IF NOT EXISTS grades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        school_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        FOREIGN KEY (school_id) REFERENCES user_schools (id)
      );

      CREATE TABLE IF NOT EXISTS teachers (
        id TEXT PRIMARY KEY,
        school_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        subject TEXT NOT NULL,
        FOREIGN KEY (school_id) REFERENCES user_schools (id)
      );

      CREATE TABLE IF NOT EXISTS lessons (
        id TEXT PRIMARY KEY,
        school_id INTEGER NOT NULL,
        grade_name TEXT NOT NULL,
        subject TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        teacher_id TEXT NOT NULL,
        preferred_days_csv TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (school_id) REFERENCES user_schools (id)
      );

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES users (id)
      );
    `);

    const cols = conn.prepare("PRAGMA table_info(users);").all().map((r) => r.name);
    if (!cols.includes("school_title")) {
      conn.exec("ALTER TABLE users ADD COLUMN school_title TEXT NOT NULL DEFAULT '';");
      if (cols.includes("full_name")) {
        conn.exec("UPDATE users SET school_title = full_name WHERE school_title = '';");
      }
    }
  });
}

initDb();

const app = express();
const isProd = process.env.NODE_ENV === "production";

app.use(express.json({ limit: "2mb" }));
app.use(
  cors({
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",").map((s) => s.trim()) : true,
    credentials: true,
  })
);
app.use(
  session({
    secret: process.env.FLASK_SECRET_KEY || process.env.SESSION_SECRET || "dev-secret-change-in-production",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: isProd ? "none" : "lax",
      secure: isProd,
    },
  })
);

function currentUser(req) {
  const uid = req.session?.user_id;
  if (!uid) return null;
  return withDb((conn) => {
    const row = conn
      .prepare("SELECT id, email, school_title, plan_id, created_at FROM users WHERE id = ?;")
      .get(uid);
    return row ? { ...row } : null;
  });
}

function createSchoolRecord(conn, userId, name, city = "", makeActive = true) {
  if (makeActive) {
    conn.prepare("UPDATE user_schools SET is_active = 0 WHERE user_id = ?;").run(userId);
  }
  const res = conn
    .prepare(
      `
      INSERT INTO user_schools (user_id, name, city, is_active, weekdays_csv)
      VALUES (?, ?, ?, ?, ?);
      `
    )
    .run(userId, String(name || "").trim(), String(city || "").trim(), makeActive ? 1 : 0, DEFAULT_DAYS.join(","));
  return Number(res.lastInsertRowid);
}

function schoolSignature(schoolObj) {
  const blob = {
    days: schoolObj?.weekdays,
    grades: schoolObj?.grades,
    teachers: (schoolObj?.teachers || []).map((t) => [t.id, t.name, t.subject]),
    lessons: (schoolObj?.lessons || []).map((l) => [
      l.id,
      l.gradeName,
      l.subject,
      l.count,
      l.teacherId,
      l.preferredDays,
    ]),
  };
  return crypto.createHash("sha1").update(JSON.stringify(blob), "utf8").digest("hex");
}

export async function sendResetEmail(toEmail, resetLink) {
  const host = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const port = Number(process.env.SMTP_PORT || "587");
  const user = (process.env.SMTP_USER || "").trim();
  const pass = (process.env.SMTP_PASS || "").trim();
  const sender = (process.env.SMTP_FROM || user).trim();

  if (!user || !pass || !sender) {
    return false;
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: sender,
    to: toEmail,
    subject: "Smart-Schedule — პაროლის აღდგენა",
    text:
      "გამარჯობა,\n\n" +
      "პაროლის აღსადგენად გადადით ბმულზე (მოქმედებს 20 წუთი):\n" +
      `${resetLink}\n\n` +
      "თუ ეს მოთხოვნა თქვენ არ გამოგიგზავნიათ, უგულებელყოფეთ ეს წერილი.",
  });

  return true;
}

function ownsSchool(conn, userId, schoolId) {
  const row = conn
    .prepare("SELECT 1 FROM user_schools WHERE id = ? AND user_id = ?;")
    .get(Number(schoolId), Number(userId));
  return Boolean(row);
}

function saveSchedule(conn, schoolObj, rows, absences) {
  conn
    .prepare(
      `
      INSERT INTO schedules (school_id, rows_json, signature, absences_json, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(school_id) DO UPDATE SET
        rows_json = excluded.rows_json,
        signature = excluded.signature,
        absences_json = excluded.absences_json,
        created_at = excluded.created_at;
      `
    )
    .run(
      schoolObj.id,
      JSON.stringify(rows),
      schoolSignature(schoolObj),
      JSON.stringify(absences),
      new Date().toISOString()
    );
}

function attachSavedSchedule(conn, schoolObj) {
  const row = conn.prepare("SELECT * FROM schedules WHERE school_id = ?;").get(schoolObj.id);
  if (!row) {
    schoolObj.schedule = null;
    schoolObj.scheduleMeta = null;
    return;
  }
  schoolObj.schedule = JSON.parse(row.rows_json);
  schoolObj.scheduleMeta = {
    createdAt: row.created_at,
    stale: row.signature !== schoolSignature(schoolObj),
    absences: JSON.parse(row.absences_json || "[]"),
  };
}

function buildUserPayload(user) {
  return withDb((conn) => {
    const schoolRows = conn
      .prepare("SELECT * FROM user_schools WHERE user_id = ? ORDER BY id ASC;")
      .all(user.id);

    const schoolsOut = [];
    let activeSchool = null;

    for (const s of schoolRows) {
      const sid = s.id;
      const parsedDays = String(s.weekdays_csv || "")
        .split(",")
        .filter(Boolean);
      const weekdays = parsedDays.length > 0 ? parsedDays : [...DEFAULT_DAYS];

      const grades = conn
        .prepare("SELECT name FROM grades WHERE school_id = ? ORDER BY id ASC;")
        .all(sid)
        .map((r) => r.name)
        .sort((a, b) => {
          const ka = _class_sort_key(a);
          const kb = _class_sort_key(b);
          for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
            if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (ka[i] ?? 0) < (kb[i] ?? 0) ? -1 : 1;
          }
          return 0;
        });

      const teachers = conn
        .prepare("SELECT id, name, subject FROM teachers WHERE school_id = ? ORDER BY rowid ASC;")
        .all(sid)
        .map((r) => ({ ...r }));

      const lessonRows = conn
        .prepare(
          "SELECT id, grade_name, subject, count, teacher_id, preferred_days_csv FROM lessons WHERE school_id = ? ORDER BY rowid ASC;"
        )
        .all(sid);

      const lessons = lessonRows
        .map((lr) => ({
          id: lr.id,
          gradeName: lr.grade_name,
          subject: lr.subject,
          count: lr.count,
          teacherId: lr.teacher_id,
          preferredDays: String(lr.preferred_days_csv || "")
            .split(",")
            .filter(Boolean),
        }))
        .sort((a, b) => {
          const ka = _class_sort_key(a.gradeName);
          const kb = _class_sort_key(b.gradeName);
          for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
            if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (ka[i] ?? 0) < (kb[i] ?? 0) ? -1 : 1;
          }
          return 0;
        });

      const sDict = {
        id: sid,
        name: s.name,
        city: s.city || "",
        weekdays,
        grades,
        teachers,
        lessons,
      };
      attachSavedSchedule(conn, sDict);
      schoolsOut.push(sDict);
      if (s.is_active === 1) {
        activeSchool = sDict;
      }
    }

    if (!activeSchool && schoolsOut.length > 0) {
      activeSchool = schoolsOut[0];
    }

    const payments = conn
      .prepare(
        "SELECT id, plan_id, amount_gel, card_last4, status, created_at FROM payments WHERE user_id = ? ORDER BY id DESC LIMIT 10;"
      )
      .all(user.id)
      .map((r) => ({ ...r }));

    const planInfo = PLANS[user.plan_id] || PLANS.free;
    return {
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        schoolTitle: user.school_title,
        planId: user.plan_id,
        plan: planInfo,
      },
      plans: Object.values(PLANS),
      payments,
      schools: schoolsOut,
      activeSchoolId: activeSchool ? activeSchool.id : null,
      activeSchool,
    };
  });
}

function activeSchoolOrError(user) {
  const payload = buildUserPayload(user);
  const school = payload.activeSchool;
  if (!school) {
    return { school: null, error: { status: 404, body: { error: "აქტიური სკოლა არ მოიძებნა." } } };
  }
  return { school, error: null };
}

app.get("/", (_req, res) => {
  const htmlInFolder = path.join(BASE_DIR, "index.html");
  if (fs.existsSync(htmlInFolder)) {
    return res.sendFile(htmlInFolder);
  }
  return res.sendFile(path.join(ROOT_DIR, "index.html"));
});

app.post("/api/contact", (req, res) => {
  const body = req.body || {};
  const name = String(body.name || "").trim().slice(0, 120);
  const email = String(body.email || "").trim().slice(0, 160);
  const phone = String(body.phone || "").trim().slice(0, 40);
  const message = String(body.message || "").trim().slice(0, 4000);

  if (!name || !email.includes("@") || !message) {
    return res.status(400).json({ error: "შეავსეთ სახელი, სწორი ელფოსტა და შეტყობინება." });
  }

  withDb((conn) => {
    conn
      .prepare(
        "INSERT INTO contact_messages (name, email, phone, message, created_at) VALUES (?, ?, ?, ?, ?);"
      )
      .run(name, email, phone, message, new Date().toISOString());
  });

  return res.json({ ok: true });
});

app.post("/api/auth/signup", (req, res) => {
  const body = req.body || {};
  const email = String(body.email || "").trim().toLowerCase();
  const schoolName = String(body.school_name || "").trim();
  const city = String(body.city || "").trim();
  const password = String(body.password || "");
  const planId = body.plan_id && body.plan_id in PLANS ? body.plan_id : "free";

  if (!email || !schoolName || password.length < 4) {
    return res
      .status(400)
      .json({ error: "შეავსეთ სკოლის დასახელება, ელფოსტა და პაროლი (მინ. 4 სიმბოლო)." });
  }

  const now = new Date().toISOString();
  let userId;
  try {
    userId = withDb((conn) => {
      const cur = conn
        .prepare(
          "INSERT INTO users (email, school_title, password_hash, plan_id, created_at) VALUES (?, ?, ?, ?, ?);"
        )
        .run(email, schoolName, hashPassword(password), planId, now);
      const uid = Number(cur.lastInsertRowid);
      createSchoolRecord(conn, uid, schoolName, city, true);
      return uid;
    });
  } catch (err) {
    if (String(err?.message || "").includes("UNIQUE")) {
      return res.status(409).json({ error: "ეს ელფოსტა უკვე რეგისტრირებულია." });
    }
    throw err;
  }

  req.session.user_id = userId;
  return res.json(buildUserPayload(currentUser(req)));
});

app.post("/api/auth/login", (req, res) => {
  const body = req.body || {};
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");

  const row = withDb((conn) => conn.prepare("SELECT * FROM users WHERE email = ?;").get(email));
  if (!row || !verifyPassword(row.password_hash, password)) {
    return res.status(401).json({ error: "არასწორი ელფოსტა ან პაროლი." });
  }

  req.session.user_id = row.id;
  return res.json(buildUserPayload(currentUser(req)));
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ authenticated: false });
  });
});

app.post("/api/auth/forgot-password", (req, res) => {
  const body = req.body || {};
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ error: "მიუთითეთ ელფოსტა." });
  }

  let devResetLink = null;
  withDb((conn) => {
    const user = conn.prepare("SELECT id, email FROM users WHERE lower(email) = ?;").get(email);
    if (user) {
      const rawToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
      const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();

      conn
        .prepare("UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0;")
        .run(user.id);
      conn
        .prepare(
          `
          INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used)
          VALUES (?, ?, ?, 0);
          `
        )
        .run(user.id, tokenHash, expiresAt);

      devResetLink = `http://127.0.0.1:5000/?reset_token=${rawToken}`;
      console.log("[DEV PASSWORD RESET LINK]:", devResetLink);
    }
  });

  const resp = { message: "თუ ეს ელფოსტა სისტემაშია, პაროლის აღდგენის ბმული გაიგზავნა." };
  if (!isProd && devResetLink) {
    resp.dev_reset_link = devResetLink;
  }
  return res.status(200).json(resp);
});

app.post("/api/auth/reset-password", (req, res) => {
  const body = req.body || {};
  const rawToken = String(body.token || "").trim();
  const newPassword = String(body.password || "");

  if (!rawToken || newPassword.length < 4) {
    return res
      .status(400)
      .json({ error: "არასწორი ტოკენი ან მოკლე პაროლი (მინ. 4 სიმბოლო)." });
  }

  const tokenHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
  const nowIso = new Date().toISOString();

  const result = withDb((conn) => {
    const row = conn
      .prepare("SELECT id, user_id, expires_at, used FROM password_reset_tokens WHERE token_hash = ?;")
      .get(tokenHash);

    if (!row || row.used || row.expires_at < nowIso) {
      return { ok: false };
    }

    conn
      .prepare("UPDATE users SET password_hash = ? WHERE id = ?;")
      .run(hashPassword(newPassword), row.user_id);
    conn.prepare("UPDATE password_reset_tokens SET used = 1 WHERE id = ?;").run(row.id);
    return { ok: true };
  });

  if (!result.ok) {
    return res.status(400).json({ error: "ბმული არასწორია ან ვადა გაუვიდა." });
  }

  return res.status(200).json({ message: "პაროლი წარმატებით განახლდა." });
});

app.get("/api/state", (req, res) => {
  const user = currentUser(req);
  if (!user) {
    return res.status(401).json({ authenticated: false, plans: Object.values(PLANS) });
  }
  return res.json(buildUserPayload(user));
});

app.post("/api/schools", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const name = String(body.name || "").trim();
  const city = String(body.city || "").trim();
  if (!name) {
    return res.status(400).json({ error: "სკოლის სახელი აუცილებელია." });
  }

  withDb((conn) => {
    createSchoolRecord(conn, user.id, name, city, true);
  });
  return res.json(buildUserPayload(user));
});

app.post("/api/schools/active", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const sid = Number((req.body || {}).school_id || 0);
  withDb((conn) => {
    conn.prepare("UPDATE user_schools SET is_active = 0 WHERE user_id = ?;").run(user.id);
    conn
      .prepare("UPDATE user_schools SET is_active = 1 WHERE user_id = ? AND id = ?;")
      .run(user.id, sid);
  });
  return res.json(buildUserPayload(user));
});

app.post("/api/weekdays", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const days = (Array.isArray(body.weekdays) ? body.weekdays : []).filter((d) =>
    DEFAULT_DAYS.includes(d)
  );
  if (days.length === 0) {
    return res.status(400).json({ error: "აირჩიეთ მინიმუმ ერთი დღე." });
  }

  withDb((conn) => {
    conn
      .prepare("UPDATE user_schools SET weekdays_csv = ? WHERE id = ? AND user_id = ?;")
      .run(days.join(","), sid, user.id);
  });
  return res.json(buildUserPayload(user));
});

app.post("/api/grades", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const plan = PLANS[user.plan_id] || PLANS.free;
  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const name = String(body.name || "").trim();
  if (!name) {
    return res.status(400).json({ error: "კლასის სახელი აუცილებელია." });
  }

  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    const cnt = conn.prepare("SELECT COUNT(*) AS c FROM grades WHERE school_id = ?;").get(sid).c;
    if (cnt >= plan.max_classes) {
      return {
        status: 403,
        body: {
          error: `${plan.name} პაკეტის ლიმიტია მაქსიმუმ ${plan.max_classes} კლასი. განაახლეთ პაკეტი.`,
        },
      };
    }
    const exists = conn
      .prepare("SELECT 1 FROM grades WHERE school_id = ? AND name = ?;")
      .get(sid, name);
    if (!exists) {
      conn.prepare("INSERT INTO grades (school_id, name) VALUES (?, ?);").run(sid, name);
    }
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.delete("/api/grades", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const name = String(body.name || "").trim();

  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    conn.prepare("DELETE FROM grades WHERE school_id = ? AND name = ?;").run(sid, name);
    conn.prepare("DELETE FROM lessons WHERE school_id = ? AND grade_name = ?;").run(sid, name);
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.post("/api/teachers", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const plan = PLANS[user.plan_id] || PLANS.free;
  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const name = String(body.name || "").trim();
  const subject = String(body.subject || "").trim();
  if (!name || !subject) {
    return res.status(400).json({ error: "შეავსეთ მასწავლებლის სახელი და საგანი." });
  }

  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    const cnt = conn.prepare("SELECT COUNT(*) AS c FROM teachers WHERE school_id = ?;").get(sid).c;
    if (cnt >= plan.max_teachers) {
      return {
        status: 403,
        body: {
          error: `${plan.name} პაკეტის ლიმიტია მაქსიმუმ ${plan.max_teachers} მასწავლებელი. განაახლეთ პაკეტი.`,
        },
      };
    }
    const tid = `T_${Date.now()}_${cnt + 1}`;
    conn
      .prepare("INSERT INTO teachers (id, school_id, name, subject) VALUES (?, ?, ?, ?);")
      .run(tid, sid, name, subject);
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.delete("/api/teachers", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const tid = String(body.teacher_id || "");

  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    const used = conn
      .prepare("SELECT 1 FROM lessons WHERE school_id = ? AND teacher_id = ? LIMIT 1;")
      .get(sid, tid);
    if (used) {
      return {
        status: 409,
        body: { error: "ამ მასწავლებელს გაკვეთილები აქვს მიბმული — ჯერ წაშალეთ ისინი." },
      };
    }
    conn.prepare("DELETE FROM teachers WHERE school_id = ? AND id = ?;").run(sid, tid);
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.post("/api/lessons", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const gradeName = String(body.grade_name || "").trim();
  const subject = String(body.subject || "").trim();
  const count = Math.max(1, Math.min(15, Number(body.count ?? 1)));
  const teacherId = String(body.teacher_id || "").trim();
  const prefDays = (Array.isArray(body.preferred_days) ? body.preferred_days : []).filter((d) =>
    DEFAULT_DAYS.includes(d)
  );

  if (!gradeName || !subject || !teacherId) {
    return res.status(400).json({ error: "აირჩიეთ კლასი, საგანი და მასწავლებელი." });
  }

  const lid = `L_${Date.now()}`;
  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    if (!conn.prepare("SELECT 1 FROM grades WHERE school_id = ? AND name = ?;").get(sid, gradeName)) {
      return { status: 400, body: { error: "კლასი ვერ მოიძებნა." } };
    }
    if (!conn.prepare("SELECT 1 FROM teachers WHERE school_id = ? AND id = ?;").get(sid, teacherId)) {
      return { status: 400, body: { error: "მასწავლებელი ვერ მოიძებნა." } };
    }
    conn
      .prepare(
        `
        INSERT INTO lessons (id, school_id, grade_name, subject, count, teacher_id, preferred_days_csv)
        VALUES (?, ?, ?, ?, ?, ?, ?);
        `
      )
      .run(lid, sid, gradeName, subject, count, teacherId, prefDays.join(","));
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.delete("/api/lessons", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const sid = Number(body.school_id || 0);
  const lid = String(body.lesson_id || "");

  const errRes = withDb((conn) => {
    if (!ownsSchool(conn, user.id, sid)) {
      return { status: 404, body: { error: "სკოლა ვერ მოიძებნა." } };
    }
    conn.prepare("DELETE FROM lessons WHERE school_id = ? AND id = ?;").run(sid, lid);
    return null;
  });

  if (errRes) return res.status(errRes.status).json(errRes.body);
  return res.json(buildUserPayload(user));
});

app.post("/api/schedule/save", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const { school, error } = activeSchoolOrError(user);
  if (error) return res.status(error.status).json(error.body);

  const body = req.body || {};
  const rawRows = Array.isArray(body.rows) ? body.rows : [];
  const tMap = Object.fromEntries((school.teachers || []).map((t) => [t.id, t]));
  const validDays = new Set(school.weekdays || DEFAULT_DAYS);
  const validGrades = new Set(school.grades || []);

  const cleanRows = [];
  for (const r of rawRows) {
    if (!r || typeof r !== "object") continue;
    const day = String(r.day || "").trim();
    const period = Number(r.period || 0);
    const gradeName = String(r.gradeName || "").trim();
    const subject = String(r.subject || "").trim();
    const teacherId = String(r.teacherId || "").trim();

    if (!validDays.has(day) || !DEFAULT_PERIODS.includes(period) || !validGrades.has(gradeName)) {
      continue;
    }
    if (!subject || !(teacherId in tMap)) continue;

    const tObj = tMap[teacherId];
    cleanRows.push({
      day,
      period,
      gradeName,
      subject,
      lessonId: r.lessonId || `M_${day}_${period}_${gradeName}`,
      teacherId,
      teacher: tObj.name,
      isSubstitute: Boolean(r.isSubstitute || false),
      note: String(r.note || "ძირითადი").trim(),
    });
  }

  const order = Object.fromEntries(DEFAULT_DAYS.map((d, i) => [d, i]));
  cleanRows.sort((a, b) => {
    const da = order[a.day] ?? 99;
    const dbDay = order[b.day] ?? 99;
    if (da !== dbDay) return da - dbDay;
    if (a.period !== b.period) return a.period - b.period;
    const ka = _class_sort_key(a.gradeName);
    const kb = _class_sort_key(b.gradeName);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
      if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (ka[i] ?? 0) < (kb[i] ?? 0) ? -1 : 1;
    }
    return 0;
  });

  withDb((conn) => {
    saveSchedule(conn, school, cleanRows, []);
  });

  const out = buildUserPayload(user);
  out.checks = validate_schedule(school, cleanRows);
  return res.json(out);
});

app.post("/api/schedule/generate", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const { school, error } = activeSchoolOrError(user);
  if (error) return res.status(error.status).json(error.body);

  if (!school.grades.length || !school.teachers.length || !school.lessons.length) {
    return res
      .status(400)
      .json({ error: "ცხრილის შესადგენად დაამატეთ კლასები, მასწავლებლები და გაკვეთილები." });
  }

  let rows;
  try {
    rows = build_schedule(school);
  } catch (err) {
    if (err instanceof ScheduleError) {
      return res.status(422).json({ error: err.message });
    }
    throw err;
  }

  withDb((conn) => {
    saveSchedule(conn, school, rows, []);
  });

  const out = buildUserPayload(user);
  out.checks = validate_schedule(school, rows);
  return res.json(out);
});

app.post("/api/schedule/reschedule", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const { school, error } = activeSchoolOrError(user);
  if (error) return res.status(error.status).json(error.body);

  if (!school.schedule) {
    return res.status(400).json({ error: "ჯერ შეადგინეთ ძირითადი ცხრილი." });
  }

  const body = req.body || {};
  const absences = (Array.isArray(body.absences) ? body.absences : [])
    .filter((a) => a && typeof a === "object")
    .map((a) => ({
      teacher_id: a.teacher_id,
      days: Array.isArray(a.days) ? [...a.days] : [],
    }));

  const extraText = String(body.extra_text || "").trim();
  if (extraText) {
    absences.push(...parse_extra_text(extraText, school.teachers, school.weekdays));
  }

  if (absences.length === 0) {
    return res.status(400).json({ error: "აირჩიეთ არმყოფი მასწავლებელი." });
  }

  let updated;
  try {
    updated = build_schedule(school, absences);
  } catch (err) {
    if (err instanceof ScheduleError) {
      return res.status(422).json({ error: err.message });
    }
    throw err;
  }

  const checks = validate_schedule(school, updated, absences);
  const tMap = Object.fromEntries((school.teachers || []).map((t) => [t.id, t.name]));
  const parts = [];
  for (const a of absences) {
    if (a.teacher_id in tMap) {
      const days = a.days && a.days.length > 0 ? a.days.join(", ") : "ყველა დღე";
      parts.push(`${tMap[a.teacher_id]} (${days})`);
    }
  }

  const subCount = updated.filter((r) => Boolean(r.isSubstitute)).length;
  const moved = updated.filter(
    (r) =>
      !school.schedule.some(
        (o) =>
          o.gradeName === r.gradeName &&
          o.day === r.day &&
          o.period === r.period &&
          o.lessonId === r.lessonId
      )
  ).length;

  const summary = checks.ok
    ? `არმყოფი: ${parts.join("; ")}. გადაწყობილია ${moved} გაკვეთილი, ` +
      `ჩანაცვლებულია ${subCount}. ყველა კლასი შევსებულია ფანჯრების გარეშე და ` +
      "არცერთი მასწავლებელი არ არის ორ კლასში ერთდროულად."
    : "ცხრილი შედგა, მაგრამ ვალიდაციამ პრობლემები აღმოაჩინა.";

  const saved = Boolean(body.save && checks.ok);
  if (saved) {
    withDb((conn) => {
      saveSchedule(conn, school, updated, absences);
    });
  }

  return res.json({
    original: school.schedule,
    updated,
    summary,
    checks,
    saved,
  });
});

app.post("/api/billing/checkout", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body || {};
  const planId = body.plan_id || "free";
  const cardNumber = String(body.card_number || "4111222233334444").replace(/\D/g, "");

  if (!(planId in PLANS)) {
    return res.status(400).json({ error: "არასწორი პაკეტი." });
  }

  const plan = PLANS[planId];
  const last4 = cardNumber.length >= 4 ? cardNumber.slice(-4) : "4242";
  const now = new Date().toISOString();

  withDb((conn) => {
    conn.prepare("UPDATE users SET plan_id = ? WHERE id = ?;").run(planId, user.id);
    conn
      .prepare(
        `
        INSERT INTO payments (user_id, plan_id, amount_gel, card_last4, status, created_at)
        VALUES (?, ?, ?, ?, 'paid', ?);
        `
      )
      .run(user.id, planId, plan.price_gel, last4, now);
  });

  return res.json(buildUserPayload(currentUser(req)));
});

const PORT = Number(process.env.PORT || 5000);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Smart-Schedule API server running on http://0.0.0.0:${PORT}`);
  });
}

export default app;