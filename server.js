"use strict";
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 5000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "admin@medicall.app").trim().toLowerCase();
const ENABLE_DEMO = process.env.ENABLE_DEMO !== "false";
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || "Patient@123";
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const SCHEDULES = ["morning", "afternoon", "evening", "night", "seasonal"];
const TUNES = ["classic_siren", "futuristic_chime", "deep_horn"];
const DOSE_STATUSES = ["taken", "pending", "missed"];

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- secrets (never hard-coded) ---------- */
function persistedSecret() {
  const f = path.join(DATA_DIR, ".secret");
  try { return fs.readFileSync(f, "utf8").trim(); } catch (_) {}
  const s = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}
const SECRET = process.env.SESSION_SECRET || persistedSecret();
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(9).toString("base64url");
  console.warn(`[MediCall] ADMIN_PASSWORD not set. Temporary admin password for this run: ${ADMIN_PASSWORD}`);
}

/* ---------- password hashing + tokens ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(pw, salt, 64).toString("hex")}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || "").split("$");
  if (alg !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  return crypto.timingSafeEqual(crypto.scryptSync(String(pw), Buffer.from(saltHex, "hex"), 64), expected);
}
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function signToken(role, id) {
  const body = Buffer.from(JSON.stringify({ role, id, exp: Date.now() + TOKEN_TTL_MS })).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}
function readToken(tok) {
  const [body, sig] = String(tok || "").split(".");
  if (!body || !sig) return null;
  const good = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > Date.now() ? p : null;
  } catch (_) { return null; }
}

/* ---------- placeholder art ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function createMedicineSVG(title) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="650" viewBox="0 0 500 650"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1F3328"/><stop offset="55%" stop-color="#47745C"/><stop offset="100%" stop-color="#85613B"/></linearGradient></defs><rect width="500" height="650" fill="url(#g)"/><circle cx="250" cy="270" r="115" fill="rgba(247,243,238,0.14)" stroke="rgba(247,243,238,0.4)" stroke-width="3"/><rect x="195" y="235" width="110" height="52" rx="26" transform="rotate(-25 250 261)" fill="#F7F3EE"/><rect x="248" y="235" width="57" height="52" rx="26" transform="rotate(-25 250 261)" fill="#C6D8CF"/><text x="250" y="445" font-family="sans-serif" font-size="26" font-weight="bold" fill="#F7F3EE" text-anchor="middle">${esc(String(title).slice(0, 18))}</text></svg>`;
  return "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg);
}
const newMed = (o) => ({
  id: "m_" + crypto.randomUUID(), name: "Medicine", dose: "1 Tablet", meal: "after",
  schedules: ["morning"], activeScheduleIdx: 0, alarmTime: "09:00", timerEnd: null,
  taken: false, takenDate: null, lastTriggeredMinute: "", photo: createMedicineSVG(o.name || "MED"), ...o
});

function ensureUserDefaults(u) {
  if (!u.emergencyContact) {
    u.emergencyContact = u.caregiver
      ? { name: "Caregiver", phone: String(u.caregiver) }
      : { name: "DGDFG", phone: "45874584" };
  }
  if (!Array.isArray(u.doseLogs)) u.doseLogs = [];
}

/* ---------- storage: cached, atomic, corruption-safe ---------- */
let db;
function load() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") {
      const bak = `${DB_FILE}.corrupt-${Date.now()}`;
      try { fs.renameSync(DB_FILE, bak); console.error("[MediCall] DB unreadable, backed up to", bak); } catch (_) {}
    }
    db = {
      adminConfig: { fixedTune: "classic_siren", forceLoud: true },
      users: [{
        id: "u_demo_1", name: "Aarav Kulkarni", identifier: "patient@medicall.app",
        passwordHash: hashPassword(DEMO_PASSWORD), caregiver: "+91 98220 45120",
        emergencyContact: { name: "DGDFG", phone: "45874584" },
        preferredDose: "1 Tablet", mealInstruction: "after", lastLogin: new Date().toISOString(),
        medicines: [
          newMed({ name: "Dolo 650", schedules: ["morning", "night"], alarmTime: "09:00", photo: createMedicineSVG("DOLO 650") }),
          newMed({ name: "Pan-D Capsule", dose: "1 Capsule", meal: "before", schedules: ["morning", "evening"], alarmTime: "08:00", photo: createMedicineSVG("PAN-D") })
        ],
        doseLogs: []
      }]
    };
    save();
  }
  db.users.forEach((u) => {
    if (u.password) { u.passwordHash = hashPassword(u.password); delete u.password; }
    ensureUserDefaults(u);
  });
  save();
}
function save() {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
load();

const publicUser = ({ passwordHash, ...u }) => u;
const adminUser = (u) => ({ ...publicUser(u), medicines: u.medicines.map(({ photo, ...m }) => m) });
const str = (v, max) => String(v ?? "").trim().slice(0, max);

/* ---------- middleware ---------- */
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://unpkg.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://unpkg.com https://*.basemaps.cartocdn.com https://server.arcgisonline.com",
      "connect-src 'self' https://unpkg.com https://overpass-api.de https://overpass.kumi.systems https://lz4.overpass-api.de https://nominatim.openstreetmap.org",
      "frame-ancestors 'none'"
    ].join("; ")
  });
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    if (hits.size > 5000) hits.clear();
    const k = req.ip + req.path, now = Date.now();
    const h = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (h.length >= max) return res.status(429).json({ error: "Too many attempts. Try again later." });
    h.push(now); hits.set(k, h); next();
  };
}
setInterval(() => hits.clear(), 3600 * 1000).unref();

function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get("authorization") || "");
  const p = m && readToken(m[1]);
  if (!p) return res.status(401).json({ error: "Please sign in again" });
  req.auth = p; next();
}
const adminOnly = (req, res, next) => (req.auth.role === "admin" ? next() : res.status(403).json({ error: "Admin only" }));
function ownUser(req, res, next) {
  if (req.auth.role !== "patient" || req.auth.id !== req.params.userId) return res.status(403).json({ error: "Forbidden" });
  req.user = db.users.find((u) => u.id === req.params.userId);
  if (!req.user) return res.status(404).json({ error: "User not found" });
  ensureUserDefaults(req.user);
  return next();
}

/* ---------- validation ---------- */
function cleanMed(b, partial) {
  const o = {}, bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  if (!partial || b.name !== undefined) { o.name = str(b.name, 60); if (!o.name) bad("Medicine name is required"); }
  if (b.dose !== undefined) o.dose = str(b.dose, 40) || "1 Tablet";
  if (b.meal !== undefined) { if (!["before", "after"].includes(b.meal)) bad("Invalid meal option"); o.meal = b.meal; }
  if (b.schedules !== undefined) {
    const s = [...new Set([].concat(b.schedules))].filter((x) => SCHEDULES.includes(x));
    if (!s.length) bad("Choose at least one schedule"); o.schedules = s;
  }
  if (b.activeScheduleIdx !== undefined) o.activeScheduleIdx = Math.max(0, parseInt(b.activeScheduleIdx, 10) || 0);
  if (b.alarmTime !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.alarmTime)) bad("Invalid alarm time"); o.alarmTime = b.alarmTime; }
  if (b.timerEnd !== undefined) { if (b.timerEnd !== null && !Number.isFinite(b.timerEnd)) bad("Invalid timer"); o.timerEnd = b.timerEnd; }
  if (b.taken !== undefined) o.taken = Boolean(b.taken);
  if (b.takenDate !== undefined) o.takenDate = b.takenDate === null ? null : str(b.takenDate, 10);
  if (b.lastTriggeredMinute !== undefined) o.lastTriggeredMinute = str(b.lastTriggeredMinute, 20);
  if (b.photo !== undefined) {
    if (!/^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]/.test(b.photo) || b.photo.length > 1.5e6) bad("Invalid or oversized photo");
    o.photo = b.photo;
  }
  return o;
}

function cleanDoseLog(b) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  const date = str(b.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) bad("Date must be YYYY-MM-DD");
  const time = str(b.time || "09:00", 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) bad("Time must be HH:MM");
  const medicineName = str(b.medicineName, 80);
  if (!medicineName) bad("Medicine name is required");
  const dose = str(b.dose, 40) || "1 Tablet";
  const meal = ["before", "after"].includes(b.meal) ? b.meal : "after";
  const status = DOSE_STATUSES.includes(b.status) ? b.status : "taken";
  const medId = b.medId ? str(b.medId, 64) : null;
  return { date, time, medId, medicineName, dose, meal, status };
}

/* ---------- nearby places proxy (cached) ---------- */
const placesCache = new Map();
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter"
];

/* ---------- routes ---------- */
app.get("/api/health", (req, res) => res.json({ status: "ok" }));
app.get("/api/config", (req, res) => res.json({ adminConfig: db.adminConfig, demoEnabled: ENABLE_DEMO }));

app.get("/api/places", rateLimit(40, 60e3), async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radiusKm = Math.min(10, Math.max(1, Number(req.query.radiusKm) || 2));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: "Invalid lat/lng" });
  }
  if (placesCache.size > 500) placesCache.clear();

  const key = `${lat.toFixed(3)},${lng.toFixed(3)}_${radiusKm}`;
  const cached = placesCache.get(key);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    return res.json({ elements: cached.elements, cached: true });
  }

  const r = radiusKm * 1000;
  const query = `[out:json][timeout:15];(node["amenity"~"pharmacy|hospital|clinic|doctors|dentist"](around:${r},${lat},${lng});way["amenity"~"pharmacy|hospital|clinic|doctors|dentist"](around:${r},${lat},${lng});node["healthcare"~"pharmacy|hospital|clinic|doctor|dentist|centre"](around:${r},${lat},${lng}););out center tags 120;`;

  for (const ep of OVERPASS_ENDPOINTS) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      const rResp = await fetch(ep, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": "MediCall-App/1.1 (contact@medicall.app)"
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: ctrl.signal
      });
      clearTimeout(t);
      if (!rResp.ok) continue;
      const data = await rResp.json();
      if (Array.isArray(data.elements)) {
        placesCache.set(key, { ts: Date.now(), elements: data.elements });
        return res.json({ elements: data.elements, cached: false });
      }
    } catch (_) {}
  }

  if (cached) return res.json({ elements: cached.elements, cached: true, stale: true });
  return res.status(503).json({ error: "Nearby map providers are temporarily busy" });
});

const session = (u) => ({ user: publicUser(u), adminConfig: db.adminConfig, token: signToken("patient", u.id) });

app.post("/api/auth/login", rateLimit(10, 15 * 60e3), (req, res) => {
  const id = str(req.body.identifier, 120).toLowerCase();
  const u = db.users.find((x) => x.identifier.toLowerCase() === id);
  if (!u || !verifyPassword(req.body.password, u.passwordHash)) return res.status(401).json({ error: "Invalid credentials" });
  ensureUserDefaults(u);
  u.lastLogin = new Date().toISOString(); save();
  res.json(session(u));
});

app.post("/api/auth/demo", rateLimit(15, 15 * 60e3), (req, res) => {
  if (!ENABLE_DEMO) return res.status(404).json({ error: "Demo is disabled" });
  const u = db.users.find((x) => x.id === "u_demo_1") || db.users[0];
  if (!u) return res.status(404).json({ error: "Demo user unavailable" });
  ensureUserDefaults(u);
  u.lastLogin = new Date().toISOString(); save();
  res.json(session(u));
});

app.post("/api/auth/register", rateLimit(10, 60 * 60e3), (req, res) => {
  const name = str(req.body.name, 80), identifier = str(req.body.identifier, 120), password = String(req.body.password || "");
  if (!name || !identifier || !password) return res.status(400).json({ error: "Name, identifier, and password are required" });
  if (password.length < 6 || password.length > 128) return res.status(400).json({ error: "Password must be 6-128 characters" });
  if (db.users.some((u) => u.identifier.toLowerCase() === identifier.toLowerCase())) return res.status(409).json({ error: "User already exists" });
  const dose = str(req.body.preferredDose, 40) || "1 Tablet", meal = req.body.mealInstruction === "before" ? "before" : "after";
  const caregiver = str(req.body.caregiver, 40);
  const u = {
    id: "u_" + crypto.randomUUID(), name, identifier, passwordHash: hashPassword(password),
    caregiver,
    emergencyContact: caregiver ? { name: "Caregiver", phone: caregiver } : { name: "DGDFG", phone: "45874584" },
    preferredDose: dose, mealInstruction: meal, lastLogin: new Date().toISOString(),
    medicines: [newMed({ name: "Daily Multivitamin", dose, meal, photo: createMedicineSVG("VITAMIN") })],
    doseLogs: []
  };
  db.users.push(u); save();
  res.status(201).json(session(u));
});

app.post("/api/auth/admin", rateLimit(5, 15 * 60e3), (req, res) => {
  const ok = safeEqual(str(req.body.email, 120).toLowerCase(), ADMIN_EMAIL) & safeEqual(req.body.password || "", ADMIN_PASSWORD);
  if (!ok) return res.status(401).json({ error: "Invalid admin credentials" });
  res.json({ token: signToken("admin", "admin"), adminConfig: db.adminConfig, users: db.users.map(adminUser) });
});

app.get("/api/users/:userId", auth, ownUser, (req, res) => res.json({ user: publicUser(req.user), adminConfig: db.adminConfig }));

app.put("/api/users/:userId/emergency-contact", auth, ownUser, (req, res) => {
  const name = str(req.body.name, 60);
  const phone = str(req.body.phone, 25).replace(/[^\d+\-\s()]/g, "");
  if (!name || !phone) return res.status(400).json({ error: "Contact name and phone are required" });
  req.user.emergencyContact = { name, phone };
  save();
  res.json({ emergencyContact: req.user.emergencyContact });
});

app.get("/api/users/:userId/dose-logs", auth, ownUser, (req, res) => {
  const month = str(req.query.month, 7);
  const doseLogs = month && /^\d{4}-\d{2}$/.test(month)
    ? req.user.doseLogs.filter((l) => l.date.startsWith(month))
    : req.user.doseLogs;
  res.json({ doseLogs });
});

app.post("/api/users/:userId/dose-logs", auth, ownUser, (req, res, next) => {
  try {
    if (req.user.doseLogs.length >= 5000) return res.status(400).json({ error: "Dose log limit reached" });
    const entry = {
      id: "dl_" + crypto.randomUUID(),
      ...cleanDoseLog(req.body),
      manual: req.body.manual !== false,
      updatedAt: new Date().toISOString()
    };
    req.user.doseLogs.push(entry);
    save();
    res.status(201).json({ log: entry, doseLogs: req.user.doseLogs });
  } catch (e) { next(e); }
});

app.patch("/api/users/:userId/dose-logs/:logId", auth, ownUser, (req, res) => {
  const entry = req.user.doseLogs.find((l) => l.id === req.params.logId);
  if (!entry) return res.status(404).json({ error: "Dose log not found" });
  if (req.body.status !== undefined) {
    if (!DOSE_STATUSES.includes(req.body.status)) return res.status(400).json({ error: "Invalid status" });
    entry.status = req.body.status;
  }
  if (req.body.time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.time)) return res.status(400).json({ error: "Invalid time" });
    entry.time = req.body.time;
  }
  if (req.body.dose !== undefined) entry.dose = str(req.body.dose, 40) || entry.dose;
  entry.updatedAt = new Date().toISOString();
  save();
  res.json({ log: entry, doseLogs: req.user.doseLogs });
});

app.delete("/api/users/:userId/dose-logs/:logId", auth, ownUser, (req, res) => {
  const before = req.user.doseLogs.length;
  req.user.doseLogs = req.user.doseLogs.filter((l) => l.id !== req.params.logId);
  if (req.user.doseLogs.length === before) return res.status(404).json({ error: "Dose log not found" });
  save();
  res.json({ doseLogs: req.user.doseLogs });
});

app.post("/api/users/:userId/medicines", auth, ownUser, (req, res, next) => {
  try {
    if (req.user.medicines.length >= 50) return res.status(400).json({ error: "Medicine limit reached" });
    const o = cleanMed(req.body, true);
    const med = newMed({ dose: req.user.preferredDose, meal: req.user.mealInstruction, ...o, photo: o.photo || createMedicineSVG(String(o.name).toUpperCase()) });
    req.user.medicines.push(med); save();
    res.status(201).json({ medicine: med, medicines: req.user.medicines });
  } catch (e) { next(e); }
});

app.put("/api/users/:userId/medicines/:medId", auth, ownUser, (req, res, next) => {
  try {
    const med = req.user.medicines.find((m) => m.id === req.params.medId);
    if (!med) return res.status(404).json({ error: "Medicine not found" });
    Object.assign(med, cleanMed(req.body, true)); save();
    res.json({ medicine: med, medicines: req.user.medicines });
  } catch (e) { next(e); }
});

app.delete("/api/users/:userId/medicines/:medId", auth, ownUser, (req, res) => {
  const before = req.user.medicines.length;
  req.user.medicines = req.user.medicines.filter((m) => m.id !== req.params.medId);
  if (req.user.medicines.length === before) return res.status(404).json({ error: "Medicine not found" });
  save(); res.json({ medicines: req.user.medicines });
});

app.get("/api/admin/overview", auth, adminOnly, (req, res) => res.json({ adminConfig: db.adminConfig, users: db.users.map(adminUser) }));

app.put("/api/admin/config", auth, adminOnly, (req, res) => {
  const { fixedTune, forceLoud } = req.body;
  if (fixedTune !== undefined) { if (!TUNES.includes(fixedTune)) return res.status(400).json({ error: "Unknown tune" }); db.adminConfig.fixedTune = fixedTune; }
  if (forceLoud !== undefined) db.adminConfig.forceLoud = Boolean(forceLoud);
  save(); res.json({ adminConfig: db.adminConfig });
});

app.post("/api/admin/users/:userId/reset-taken", auth, adminOnly, (req, res) => {
  const u = db.users.find((x) => x.id === req.params.userId);
  if (!u) return res.status(404).json({ error: "User not found" });
  u.medicines.forEach((m) => { m.taken = false; m.takenDate = null; });
  save(); res.json({ users: db.users.map(adminUser) });
});

app.delete("/api/admin/users/:userId", auth, adminOnly, (req, res) => {
  if (req.params.userId === "u_demo_1") return res.status(400).json({ error: "Cannot delete default demo user" });
  db.users = db.users.filter((u) => u.id !== req.params.userId);
  save(); res.json({ users: db.users.map(adminUser) });
});

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, req, res, next) => {
  if (err.type === "entity.too.large") return res.status(413).json({ error: "Payload too large" });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(err); res.status(500).json({ error: "Server error" });
});

app.listen(PORT, () => console.log(`MediCall running on port ${PORT}`));
