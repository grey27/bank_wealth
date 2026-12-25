/**
 * 服务端数据：wealth.sqlite。
 * 浏览器接口仍按原来的 observer_* 字符串形状读写，落盘拆进下面这些表。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(ROOT, "wealth.sqlite");

function openDatabase(file) {
  try {
    const Database = require("better-sqlite3");
    const db = new Database(file);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    return db;
  } catch (err) {
    const code = err && err.code;
    const missing = code === "MODULE_NOT_FOUND" || code === "ERR_DLOPEN_FAILED";
    if (!missing) throw err;
    const builtin = typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:sqlite")
      : null;
    const DatabaseSync = builtin && builtin.DatabaseSync;
    if (!DatabaseSync) {
      throw new Error("缺少数据库模块 better-sqlite3。请在项目目录执行 npm install 后再启动。");
    }
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    let depth = 0;
    db.pragma = (source) => db.exec("PRAGMA " + source);
    db.transaction = (fn) => (...args) => {
      const save = "sp_" + depth;
      if (depth === 0) db.exec("BEGIN");
      else db.exec("SAVEPOINT " + save);
      depth += 1;
      try {
        const result = fn(...args);
        depth -= 1;
        if (depth === 0) db.exec("COMMIT");
        else db.exec("RELEASE " + save);
        return result;
      } catch (error) {
        depth -= 1;
        if (depth === 0) db.exec("ROLLBACK");
        else {
          db.exec("ROLLBACK TO " + save);
          db.exec("RELEASE " + save);
        }
        throw error;
      }
    };
    return db;
  }
}

const LABELS = {
  core: "产品目录与偏好",
  nav: "净值缓存",
  log: "运行日志（抓取调试）",
};

const db = openDatabase(DB_FILE);

db.exec(`
CREATE TABLE IF NOT EXISTS product (
  code TEXT PRIMARY KEY,
  bank TEXT NOT NULL,
  name TEXT,
  manager TEXT,
  term TEXT,
  term_days INTEGER,
  risk TEXT,
  established TEXT,
  target REAL,
  confirm_days INTEGER,
  stock TEXT,
  quota TEXT,
  benchmark TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_product_bank ON product(bank);

CREATE TABLE IF NOT EXISTS product_patch (
  code TEXT PRIMARY KEY,
  name TEXT,
  manager TEXT,
  term TEXT,
  term_days INTEGER,
  risk TEXT,
  established TEXT,
  stock TEXT,
  edited INTEGER,
  extra_json TEXT
);

CREATE TABLE IF NOT EXISTS product_hidden (
  code TEXT PRIMARY KEY,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS product_fav (
  code TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS product_prefer_bank (
  code TEXT PRIMARY KEY,
  bank TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_mark (
  code TEXT NOT NULL,
  mark TEXT NOT NULL,
  PRIMARY KEY (code, mark)
);

CREATE TABLE IF NOT EXISTS bank_refresh_msg (
  bank TEXT PRIMARY KEY,
  message TEXT
);

CREATE TABLE IF NOT EXISTS nav_snapshot (
  code TEXT PRIMARY KEY,
  name TEXT,
  manager TEXT,
  bank TEXT,
  kind TEXT,
  nav REAL,
  nav_date TEXT,
  nav_latest REAL,
  currency TEXT,
  remain_quota REAL,
  quota_state TEXT,
  nav_via TEXT,
  nav_port TEXT,
  last_src_mode TEXT,
  last_src_via TEXT,
  last_src_port TEXT,
  benchmark TEXT,
  benchmark_full TEXT,
  sources_json TEXT,
  extra_json TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS nav_point (
  code TEXT NOT NULL,
  nav_date TEXT NOT NULL,
  nav REAL NOT NULL,
  acc_nav REAL,
  PRIMARY KEY (code, nav_date)
);

-- 每个产品最新净值日的年化。入库时就算好，列表按 7日/1月/3月 排序不再把全部净值拉到浏览器重算。
CREATE TABLE IF NOT EXISTS nav_metric (
  code TEXT PRIMARY KEY,
  y7 REAL,
  y14 REAL,
  y1m REAL,
  y3m REAL,
  since_ann REAL
);
CREATE INDEX IF NOT EXISTS idx_metric_y7 ON nav_metric(y7);
CREATE INDEX IF NOT EXISTS idx_metric_y14 ON nav_metric(y14);
CREATE INDEX IF NOT EXISTS idx_metric_y1m ON nav_metric(y1m);
CREATE INDEX IF NOT EXISTS idx_metric_y3m ON nav_metric(y3m);
CREATE INDEX IF NOT EXISTS idx_metric_since ON nav_metric(since_ann);

CREATE TABLE IF NOT EXISTS refresh_state (
  code TEXT PRIMARY KEY,
  refreshed_at INTEGER,
  duration_ms INTEGER,
  failed INTEGER NOT NULL DEFAULT 0,
  breakdown_json TEXT
);

CREATE TABLE IF NOT EXISTS holding (
  holding_id TEXT PRIMARY KEY,
  product_id TEXT,
  product_name TEXT,
  agency_name TEXT,
  product_category TEXT,
  trades_json TEXT,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_holding_product ON holding(product_id);

CREATE TABLE IF NOT EXISTS boc_sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at TEXT,
  ok INTEGER,
  source TEXT,
  total_count INTEGER,
  pages INTEGER,
  fetched INTEGER,
  added INTEGER,
  updated INTEGER,
  removed_stale INTEGER,
  skipped_same INTEGER,
  skipped_other INTEGER,
  skipped_hidden INTEGER,
  invalid INTEGER,
  elapsed_ms INTEGER,
  error TEXT,
  note TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_boc_sync_ran ON boc_sync_log(ran_at);

CREATE TABLE IF NOT EXISTS app_setting (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS aux_map (
  namespace TEXT NOT NULL,
  code TEXT NOT NULL,
  value TEXT,
  PRIMARY KEY (namespace, code)
);
`);

try {
  const holdingCols = db.prepare("PRAGMA table_info(holding)").all().map((c) => c.name);
  if (!holdingCols.includes("product_code")) db.exec("ALTER TABLE holding ADD COLUMN product_code TEXT");
} catch (e) { /* 旧库补列失败时仍按原字段读写 */ }

function parseVal(v) {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch (e) { return v; }
}
function asStored(v) {
  if (v == null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}
function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function getSetting(key) {
  const row = db.prepare("SELECT value FROM app_setting WHERE key = ?").get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare("INSERT INTO app_setting(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value == null ? null : String(value));
}

const NAV_KEYS = new Set([
  "series", "name", "manager", "kind", "remainQuota", "currency", "quotaState",
  "navVia", "navPort", "navSources", "lastSrcMode", "lastSrcVia", "lastSrcPort",
  "code", "bank", "nav", "navDate", "navLatest", "benchmark", "benchmarkFull",
]);

function replaceRegistry(reg) {
  db.prepare("DELETE FROM product").run();
  db.prepare("DELETE FROM product_patch").run();
  db.prepare("DELETE FROM product_hidden").run();
  const ins = db.prepare(`INSERT INTO product(
    code, bank, name, manager, term, term_days, risk, established, target,
    confirm_days, stock, quota, benchmark, updated_at
  ) VALUES (
    @code, @bank, @name, @manager, @term, @term_days, @risk, @established, @target,
    @confirm_days, @stock, @quota, @benchmark, @updated_at
  )`);
  const now = new Date().toISOString();
  for (const item of reg.custom || []) {
    if (!item || !item.code) continue;
    const code = String(item.code).trim().toUpperCase();
    if (!code) continue;
    ins.run({
      code,
      bank: String(item.bank || ""),
      name: item.name || "",
      manager: item.manager || "",
      term: item.term || "",
      term_days: numOrNull(item.termDays),
      risk: item.risk || "",
      established: item.established || "",
      target: numOrNull(item.target),
      confirm_days: item.confirm == null || item.confirm === "" ? null : numOrNull(item.confirm),
      stock: item.stock || "",
      quota: item.quota || "",
      benchmark: item.benchmark || "",
      updated_at: now,
    });
  }
  const pins = db.prepare(`INSERT INTO product_patch(
    code, name, manager, term, term_days, risk, established, stock, edited, extra_json
  ) VALUES (
    @code, @name, @manager, @term, @term_days, @risk, @established, @stock, @edited, @extra_json
  )`);
  const known = new Set(["name", "manager", "term", "termDays", "risk", "established", "stock", "edited"]);
  for (const code of Object.keys(reg.patches || {})) {
    const p = reg.patches[code] || {};
    const extra = {};
    for (const k of Object.keys(p)) if (!known.has(k)) extra[k] = p[k];
    pins.run({
      code: String(code).trim().toUpperCase(),
      name: p.name == null ? null : String(p.name),
      manager: p.manager == null ? null : String(p.manager),
      term: p.term == null ? null : String(p.term),
      term_days: p.termDays == null ? null : numOrNull(p.termDays),
      risk: p.risk == null ? null : String(p.risk),
      established: p.established == null ? null : String(p.established),
      stock: p.stock == null ? null : String(p.stock),
      edited: p.edited ? 1 : 0,
      extra_json: Object.keys(extra).length ? JSON.stringify(extra) : null,
    });
  }
  const hide = db.prepare("INSERT INTO product_hidden(code, created_at) VALUES(?, ?)");
  for (const code of reg.hidden || []) {
    const c = String(code || "").trim().toUpperCase();
    if (c) hide.run(c, now);
  }
}

function loadRegistry() {
  const custom = db.prepare("SELECT * FROM product ORDER BY code").all().map((r) => ({
    bank: r.bank,
    code: r.code,
    name: r.name || "",
    manager: r.manager || "",
    term: r.term || "",
    termDays: r.term_days == null ? null : r.term_days,
    risk: r.risk || "",
    established: r.established || "",
    target: r.target == null ? 0.028 : r.target,
    confirm: r.confirm_days,
    stock: r.stock || "",
    quota: r.quota || "",
    benchmark: r.benchmark || "",
  }));
  const patches = {};
  for (const r of db.prepare("SELECT * FROM product_patch").all()) {
    const p = {};
    if (r.name != null) p.name = r.name;
    if (r.manager != null) p.manager = r.manager;
    if (r.term != null) p.term = r.term;
    if (r.term_days != null) p.termDays = r.term_days;
    if (r.risk != null) p.risk = r.risk;
    if (r.established != null) p.established = r.established;
    if (r.stock != null) p.stock = r.stock;
    if (r.edited) p.edited = true;
    if (r.extra_json) {
      try { Object.assign(p, JSON.parse(r.extra_json)); } catch (e) {}
    }
    patches[r.code] = p;
  }
  const hidden = db.prepare("SELECT code FROM product_hidden ORDER BY code").all().map((r) => r.code);
  return { custom, patches, hidden };
}

function replaceObjectRows(table, obj, insertSql, mapRow) {
  db.prepare("DELETE FROM " + table).run();
  if (!obj || typeof obj !== "object") return;
  const ins = db.prepare(insertSql);
  for (const key of Object.keys(obj)) ins.run(mapRow(key, obj[key]));
}

function saveCore(data) {
  if (data.observer_reg_v1 != null) {
    const reg = parseVal(data.observer_reg_v1) || {};
    replaceRegistry({
      custom: Array.isArray(reg.custom) ? reg.custom : [],
      patches: reg.patches && typeof reg.patches === "object" ? reg.patches : {},
      hidden: Array.isArray(reg.hidden) ? reg.hidden : [],
    });
  }
  if (data.observer_favs != null) {
    const favs = parseVal(data.observer_favs);
    db.prepare("DELETE FROM product_fav").run();
    if (Array.isArray(favs)) {
      const ins = db.prepare("INSERT INTO product_fav(code, sort_order) VALUES(?, ?)");
      favs.forEach((code, i) => {
        const c = String(code || "").trim().toUpperCase();
        if (c) ins.run(c, i);
      });
    }
  }
  if (data.observer_prefer_bank != null) {
    replaceObjectRows(
      "product_prefer_bank",
      parseVal(data.observer_prefer_bank),
      "INSERT INTO product_prefer_bank(code, bank) VALUES(?, ?)",
      (code, bank) => [String(code).trim().toUpperCase(), String(bank || "")],
    );
  }
  if (data.observer_info_complete != null || data.observer_summary_ok != null) {
    const keepOther = data.observer_info_complete == null || data.observer_summary_ok == null;
    if (!keepOther) db.prepare("DELETE FROM product_mark").run();
    const fill = (mark, raw) => {
      if (raw == null) return;
      db.prepare("DELETE FROM product_mark WHERE mark = ?").run(mark);
      const obj = parseVal(raw);
      if (!obj || typeof obj !== "object") return;
      const ins = db.prepare("INSERT INTO product_mark(code, mark) VALUES(?, ?)");
      for (const code of Object.keys(obj)) {
        if (obj[code]) ins.run(String(code).trim().toUpperCase(), mark);
      }
    };
    fill("info_complete", data.observer_info_complete);
    fill("summary_ok", data.observer_summary_ok);
  }
  if (data.observer_bank_refresh_msg != null) {
    replaceObjectRows(
      "bank_refresh_msg",
      parseVal(data.observer_bank_refresh_msg),
      "INSERT INTO bank_refresh_msg(bank, message) VALUES(?, ?)",
      (bank, message) => [String(bank), String(message || "")],
    );
  }
  if (data.observer_show_time != null) setSetting("observer_show_time", asStored(parseVal(data.observer_show_time)));
  const known = new Set([
    "observer_reg_v1", "observer_favs", "observer_prefer_bank", "observer_info_complete",
    "observer_summary_ok", "observer_bank_refresh_msg", "observer_show_time",
  ]);
  const extras = Object.keys(data).filter((k) => !known.has(k));
  if (extras.length || data.observer_reg_v1 != null) {
    const old = db.prepare("SELECT key FROM app_setting WHERE key LIKE 'core_extra:%'").all();
    for (const row of old) db.prepare("DELETE FROM app_setting WHERE key = ?").run(row.key);
    for (const k of extras) setSetting("core_extra:" + k, asStored(data[k]));
  }
}

function readCoreData() {
  const data = {};
  const reg = loadRegistry();
  if (reg.custom.length || Object.keys(reg.patches).length || reg.hidden.length) {
    data.observer_reg_v1 = JSON.stringify(reg);
  }
  const favs = db.prepare("SELECT code FROM product_fav ORDER BY sort_order").all().map((r) => r.code);
  if (favs.length) data.observer_favs = JSON.stringify(favs);
  const prefer = {};
  for (const r of db.prepare("SELECT code, bank FROM product_prefer_bank").all()) prefer[r.code] = r.bank;
  if (Object.keys(prefer).length) data.observer_prefer_bank = JSON.stringify(prefer);
  for (const mark of ["info_complete", "summary_ok"]) {
    const obj = {};
    for (const r of db.prepare("SELECT code FROM product_mark WHERE mark = ?").all(mark)) obj[r.code] = 1;
    if (Object.keys(obj).length) data[mark === "info_complete" ? "observer_info_complete" : "observer_summary_ok"] = JSON.stringify(obj);
  }
  const msgs = {};
  for (const r of db.prepare("SELECT bank, message FROM bank_refresh_msg").all()) msgs[r.bank] = r.message;
  if (Object.keys(msgs).length) data.observer_bank_refresh_msg = JSON.stringify(msgs);
  const show = getSetting("observer_show_time");
  if (show != null) data.observer_show_time = show;
  for (const row of db.prepare("SELECT key, value FROM app_setting WHERE key LIKE 'core_extra:%'").all()) {
    data[row.key.slice("core_extra:".length)] = row.value;
  }
  return data;
}

function saveNav(data) {
  let map = parseVal(data.observer_lookup_real) || {};
  const legacy = parseVal(data.observer_lookup_icbc);
  if (legacy && typeof legacy === "object") {
    for (const code of Object.keys(legacy)) if (map[code] == null) map[code] = legacy[code];
  }
  if (!map || typeof map !== "object") return;
  db.prepare("DELETE FROM nav_point").run();
  db.prepare("DELETE FROM nav_snapshot").run();
  db.prepare("DELETE FROM nav_metric").run();
  const snap = db.prepare(`INSERT INTO nav_snapshot(
    code, name, manager, bank, kind, nav, nav_date, nav_latest, currency, remain_quota,
    quota_state, nav_via, nav_port, last_src_mode, last_src_via, last_src_port,
    benchmark, benchmark_full, sources_json, extra_json, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const point = db.prepare("INSERT OR REPLACE INTO nav_point(code, nav_date, nav, acc_nav) VALUES(?, ?, ?, ?)");
  const now = new Date().toISOString();
  for (const rawCode of Object.keys(map)) {
    const rec = map[rawCode];
    if (!rec || typeof rec !== "object") continue;
    insertNavRecord(snap, point, String(rec.code || rawCode), rec, now);
  }
}

// 与页面 computeMetrics 的 annAt 同一口径：从最早净值日补齐到最新净值日的自然日，
// 未披露日沿用上一净值，再从最新日往回推 n 个日历日。历史不足 n 天返回 null。
function addDaysISO(ds, n) {
  const y = +ds.slice(0, 4);
  const m = +ds.slice(5, 7);
  const dd = +ds.slice(8, 10);
  const a = Math.floor((14 - m) / 12);
  const yy = y + 4800 - a;
  const mm = m + 12 * a - 3;
  const num = dd + Math.floor((153 * mm + 2) / 5) + 365 * yy + Math.floor(yy / 4)
    - Math.floor(yy / 100) + Math.floor(yy / 400) - 32045 + n;
  const A = num + 32044;
  const B = Math.floor((4 * A + 3) / 146097);
  const C = A - Math.floor((146097 * B) / 4);
  const D = Math.floor((4 * C + 3) / 1461);
  const E = C - Math.floor((1461 * D) / 4);
  const M = Math.floor((5 * E + 2) / 153);
  const day = E - Math.floor((153 * M + 2) / 5) + 1;
  const mn = M + 3 - 12 * Math.floor(M / 10);
  const yr = 100 * B + D - 4800 + Math.floor(M / 10);
  return yr + "-" + String(mn).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

export function annualizedFromSeries(series) {
  const pts = (series || []).filter((p) => p && p[0] && Number.isFinite(Number(p[1])));
  const empty = { y7: null, y14: null, y1m: null, y3m: null, since: null };
  if (!pts.length) return empty;
  pts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const navMap = {};
  for (const p of pts) navMap[p[0]] = Number(p[1]);
  const start = pts[0][0];
  const end = pts[pts.length - 1][0];
  const daily = [];
  let last = Number(pts[0][1]);
  for (let cur = start; cur <= end; cur = addDaysISO(cur, 1)) {
    if (navMap[cur] !== undefined) last = navMap[cur];
    daily.push(last);
  }
  const i = daily.length - 1;
  const ann = (n) => {
    if (i < n) return null;
    const prev = daily[i - n];
    if (!prev || prev <= 0) return null;
    return Math.round((daily[i] / prev - 1) * 365 / n * 100 * 100) / 100;
  };
  return { y7: ann(7), y14: ann(14), y1m: ann(30), y3m: ann(90), since: ann(i) };
}

function saveMetrics(code, series) {
  const m = annualizedFromSeries(series);
  db.prepare(`INSERT OR REPLACE INTO nav_metric(code, y7, y14, y1m, y3m, since_ann)
    VALUES(?, ?, ?, ?, ?, ?)`).run(code, m.y7, m.y14, m.y1m, m.y3m, m.since);
}

function insertNavRecord(snap, point, rawCode, rec, now) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!code || !rec || typeof rec !== "object") return;
  const extra = {};
  for (const k of Object.keys(rec)) if (!NAV_KEYS.has(k)) extra[k] = rec[k];
  snap.run(
    code,
    rec.name || "",
    rec.manager || "",
    rec.bank || "",
    rec.kind || "",
    numOrNull(rec.nav),
    rec.navDate || "",
    numOrNull(rec.navLatest),
    rec.currency || "",
    numOrNull(rec.remainQuota),
    rec.quotaState || "",
    rec.navVia || "",
    rec.navPort || "",
    rec.lastSrcMode || "",
    rec.lastSrcVia || "",
    rec.lastSrcPort || "",
    rec.benchmark || "",
    rec.benchmarkFull || "",
    JSON.stringify(rec.navSources || []),
    Object.keys(extra).length ? JSON.stringify(extra) : null,
    now,
  );
  const series = Array.isArray(rec.series) ? rec.series : [];
  for (const pt of series) {
    if (!pt || !pt[0]) continue;
    const nav = Number(pt[1]);
    if (!Number.isFinite(nav)) continue;
    const acc = pt.length > 2 && pt[2] != null && pt[2] !== "" ? numOrNull(pt[2]) : null;
    point.run(code, String(pt[0]), nav, acc);
  }
  saveMetrics(code, series);
}

export function upsertNavRecord(code, record) {
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const c = String((record && record.code) || code || "").trim().toUpperCase();
    if (!c) return;
    db.prepare("DELETE FROM nav_point WHERE code = ?").run(c);
    db.prepare("DELETE FROM nav_snapshot WHERE code = ?").run(c);
    db.prepare("DELETE FROM nav_metric WHERE code = ?").run(c);
    const snap = db.prepare(`INSERT INTO nav_snapshot(
      code, name, manager, bank, kind, nav, nav_date, nav_latest, currency, remain_quota,
      quota_state, nav_via, nav_port, last_src_mode, last_src_via, last_src_port,
      benchmark, benchmark_full, sources_json, extra_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const point = db.prepare("INSERT OR REPLACE INTO nav_point(code, nav_date, nav, acc_nav) VALUES(?, ?, ?, ?)");
    insertNavRecord(snap, point, c, record, now);
  });
  tx();
}

function readNavMap(codes) {
  const map = {};
  const limited = Array.isArray(codes) && codes.length > 0;
  const marks = limited ? codes.map(() => "?").join(",") : "";
  const snaps = limited
    ? db.prepare(`SELECT * FROM nav_snapshot WHERE code IN (${marks})`).all(...codes)
    : db.prepare("SELECT * FROM nav_snapshot").all();
  for (const r of snaps) {
    let sources = [];
    try { sources = JSON.parse(r.sources_json || "[]"); } catch (e) { sources = []; }
    let extra = {};
    try { extra = r.extra_json ? JSON.parse(r.extra_json) : {}; } catch (e) { extra = {}; }
    map[r.code] = Object.assign(extra, {
      code: r.code,
      name: r.name || "",
      manager: r.manager || "",
      bank: r.bank || "",
      kind: r.kind || "nav",
      nav: r.nav,
      navDate: r.nav_date || "",
      navLatest: r.nav_latest,
      currency: r.currency || "",
      remainQuota: r.remain_quota,
      quotaState: r.quota_state || "",
      navVia: r.nav_via || "",
      navPort: r.nav_port || "",
      lastSrcMode: r.last_src_mode || "",
      lastSrcVia: r.last_src_via || "",
      lastSrcPort: r.last_src_port || "",
      benchmark: r.benchmark || "",
      benchmarkFull: r.benchmark_full || "",
      navSources: sources,
      series: [],
    });
  }
  const points = limited
    ? db.prepare(`SELECT code, nav_date, nav, acc_nav FROM nav_point WHERE code IN (${marks}) ORDER BY code, nav_date`).all(...codes)
    : db.prepare("SELECT code, nav_date, nav, acc_nav FROM nav_point ORDER BY code, nav_date").all();
  for (const r of points) {
    if (!map[r.code]) {
      map[r.code] = { code: r.code, series: [] };
    }
    map[r.code].series.push([r.nav_date, r.nav, r.acc_nav]);
  }
  return map;
}

export function readNavForCodes(codes) {
  const list = [];
  const seen = new Set();
  for (const raw of codes || []) {
    const code = String(raw || "").trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    list.push(code);
  }
  if (!list.length) return {};
  return readNavMap(list);
}

// 中国银行净值定时任务用：收藏在前，隐藏产品不抓。
export function listBocNavTargets() {
  return db.prepare(`
    SELECT p.code AS code, p.name AS name,
           CASE WHEN f.code IS NULL THEN 0 ELSE 1 END AS fav
    FROM product p
    LEFT JOIN product_fav f ON f.code = p.code
    WHERE p.bank = 'boc'
      AND p.code NOT IN (SELECT code FROM product_hidden)
    ORDER BY CASE WHEN f.code IS NULL THEN 1 ELSE 0 END, COALESCE(f.sort_order, 0), p.code
  `).all();
}

export function countBocRefreshSince(ms) {
  const row = db.prepare(`
    SELECT COUNT(*) AS n
    FROM refresh_state r
    JOIN product p ON p.code = r.code
    WHERE p.bank = 'boc' AND r.refreshed_at >= ?
  `).get(Number(ms) || 0);
  return row ? Number(row.n) || 0 : 0;
}

export function latestBocCatalogOkAt() {
  const row = db.prepare("SELECT MAX(ran_at) AS t FROM boc_sync_log WHERE ok = 1").get();
  if (!row || !row.t) return 0;
  const n = Date.parse(row.t);
  return Number.isFinite(n) ? n : 0;
}

export function touchRefreshAt(code, durationMs) {
  const c = String(code || "").trim().toUpperCase();
  if (!c) return;
  const ms = durationMs == null ? null : Math.round(Number(durationMs));
  const now = Date.now();
  const row = db.prepare("SELECT code FROM refresh_state WHERE code = ?").get(c);
  if (row) {
    db.prepare("UPDATE refresh_state SET refreshed_at = ?, duration_ms = ?, failed = 0 WHERE code = ?").run(now, ms, c);
  } else {
    db.prepare("INSERT INTO refresh_state(code, refreshed_at, duration_ms, failed) VALUES(?, ?, ?, 0)").run(c, now, ms);
  }
}

// 首页列表。默认每页 20 条，只附带这一页的净值序列。
// 万收、名称、风险、成立日、净值日、持有天数在全表排序后分页；
// 其余指标列由页面在当前页内排序（不把全部净值序列拉到浏览器）。
export function queryProductPage(opt) {
  const o = opt || {};
  const brief = o.brief === true || o.brief === "1" || o.brief === 1;
  const pageSize = brief ? 5000 : Math.min(100, Math.max(1, Number(o.pageSize) || 20));
  let page = brief ? 1 : Math.max(1, Number(o.page) || 1);
  const bank = String(o.bank || "").trim();
  const q = String(o.q || "").trim();
  const sort = String(o.sort || "dailyWan");
  const desc = String(o.order || "desc").toLowerCase() !== "asc";
  const dir = desc ? "DESC" : "ASC";
  const estDir = desc ? "ASC" : "DESC";
  const fav = o.fav === true || o.fav === "1" || o.fav === 1;
  let codeList = null;
  if (o.codes != null) {
    const raw = Array.isArray(o.codes) ? o.codes : String(o.codes).split(",");
    codeList = [];
    const seen = new Set();
    for (const item of raw) {
      const code = String(item || "").trim().toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      codeList.push(code);
    }
  }

  const where = ["p.code NOT IN (SELECT code FROM product_hidden)"];
  const args = [];
  if (bank && bank !== "all") {
    where.push("p.bank = ?");
    args.push(bank);
  }
  if (q) {
    const like = "%" + q.replace(/[%_]/g, "") + "%";
    where.push("(p.name LIKE ? OR UPPER(p.code) LIKE UPPER(?) OR IFNULL(p.manager,'') LIKE ?)");
    args.push(like, like, like);
  }
  if (fav) where.push("p.code IN (SELECT code FROM product_fav)");
  if (codeList) {
    if (!codeList.length) {
      return { total: 0, page: 1, pageSize, pages: 1, sort, sortLocal: false, items: [], nav: {}, bankStats: [] };
    }
    where.push(`p.code IN (${codeList.map(() => "?").join(",")})`);
    args.push(...codeList);
  }
  const quota = String(o.quota || "").trim();
  // 与列表「额度」列同一判定顺序：有额度 / 没有 / 已售罄 / 未知。
  if (quota === "ok" || quota === "none" || quota === "out" || quota === "unknown") {
    where.push(`(
      CASE
        WHEN json_extract(s.extra_json, '$.quotaText') = '有额度' THEN 'ok'
        WHEN json_extract(s.extra_json, '$.quotaText') = '没有' THEN 'none'
        WHEN (s.remain_quota IS NOT NULL AND s.remain_quota <= 0) OR s.quota_state = 'sold_out' THEN 'out'
        WHEN json_extract(s.extra_json, '$.quotaText') IS NOT NULL
             AND TRIM(json_extract(s.extra_json, '$.quotaText')) != '' THEN 'ok'
        WHEN s.remain_quota IS NOT NULL AND s.remain_quota > 0 THEN 'ok'
        WHEN s.quota_state = 'available' THEN 'ok'
        ELSE 'unknown'
      END
    ) = ?`);
    args.push(quota);
  }
  const whereSql = where.join(" AND ");
  const fromSql = "FROM product p LEFT JOIN nav_snapshot s ON s.code = p.code";
  const total = db.prepare(`SELECT COUNT(*) AS n ${fromSql} WHERE ${whereSql}`).get(...args).n;
  const pageCount = brief ? 1 : Math.max(1, Math.ceil(total / pageSize) || 1);
  if (page > pageCount) page = pageCount;

  const orderMap = {
    name: `p.name COLLATE NOCASE ${dir}, p.code`,
    risk: `CASE WHEN p.risk IS NULL OR p.risk = '' THEN 1 ELSE 0 END, p.risk ${dir}, p.code`,
    established: `CASE WHEN p.established IS NULL OR p.established = '' THEN 1 ELSE 0 END, p.established ${dir}, p.code`,
    navDate: `CASE WHEN s.nav_date IS NULL OR s.nav_date = '' THEN 1 ELSE 0 END, s.nav_date ${dir}, p.code`,
    cycleDays: `CASE WHEN p.term_days IS NULL THEN 1 ELSE 0 END, p.term_days ${dir}, p.code`,
    holdDays: `CASE WHEN p.term_days IS NULL THEN 1 ELSE 0 END, p.term_days ${dir}, p.code`,
    estDays: `CASE WHEN p.established IS NULL OR p.established = '' THEN 1 ELSE 0 END, p.established ${estDir}, p.code`,
    dailyWan: `CASE WHEN w.daily_wan IS NULL THEN 1 ELSE 0 END, w.daily_wan ${dir}, p.code`,
    // 年化在写入净值时就算好，存在 nav_metric 里，空值排在最后
    y7: `CASE WHEN m.y7 IS NULL THEN 1 ELSE 0 END, m.y7 ${dir}, p.code`,
    y14: `CASE WHEN m.y14 IS NULL THEN 1 ELSE 0 END, m.y14 ${dir}, p.code`,
    y1m: `CASE WHEN m.y1m IS NULL THEN 1 ELSE 0 END, m.y1m ${dir}, p.code`,
    y3m: `CASE WHEN m.y3m IS NULL THEN 1 ELSE 0 END, m.y3m ${dir}, p.code`,
    since: `CASE WHEN m.since_ann IS NULL THEN 1 ELSE 0 END, m.since_ann ${dir}, p.code`,
  };
  const sortLocal = !orderMap[sort];
  const orderSql = orderMap[sort] || orderMap.name;
  const offset = brief ? 0 : (page - 1) * pageSize;
  const limit = brief ? 5000 : pageSize;
  const rank = o.rank === true || o.rank === "1" || o.rank === 1;
  // 年化、额度、来源等要按页面上看到的值全表排。这里把命中的产品一次返回，
  // 由页面算完指标再排序、再切页。名称/万收等仍在 SQL 里排完再分页。
  if (rank || brief) {
    const items = db.prepare(`
      SELECT p.code AS code, p.bank AS bank, p.name AS name
      ${fromSql}
      WHERE ${whereSql}
    `).all(...args);
    const codes = items.map((r) => r.code);
    return {
      total: items.length,
      page: 1,
      pageSize: items.length,
      pages: 1,
      sort,
      sortLocal: true,
      rank: !!rank,
      items: items.map((r) => ({ code: r.code, bank: r.bank, name: r.name || "" })),
      nav: rank ? readNavForCodes(codes) : {},
      bankStats: [],
    };
  }
  // 万收只需要每个产品最近两个净值点。按代码走主键，避免每次打开都对全部净值做窗口排序。
  const items = db.prepare(`
    SELECT p.code AS code, p.bank AS bank, p.name AS name
    FROM product p
    LEFT JOIN nav_snapshot s ON s.code = p.code
    LEFT JOIN nav_metric m ON m.code = p.code
    LEFT JOIN (
      SELECT code,
             CASE
               WHEN prev_nav IS NULL OR prev_nav = 0 OR nav IS NULL THEN NULL
               WHEN IFNULL(term, 'daily') != 'daily'
                    AND prev_date IS NOT NULL
                    AND (julianday(nav_date) - julianday(prev_date)) >= 4
                 THEN ((nav - prev_nav) / prev_nav * 10000.0)
                      / (julianday(nav_date) - julianday(prev_date))
               ELSE (nav - prev_nav) / prev_nav * 10000.0
             END AS daily_wan
      FROM (
        SELECT p2.code AS code, p2.term AS term,
               (SELECT nav FROM nav_point WHERE code = p2.code ORDER BY nav_date DESC LIMIT 1) AS nav,
               (SELECT nav_date FROM nav_point WHERE code = p2.code ORDER BY nav_date DESC LIMIT 1) AS nav_date,
               (SELECT nav FROM nav_point WHERE code = p2.code ORDER BY nav_date DESC LIMIT 1 OFFSET 1) AS prev_nav,
               (SELECT nav_date FROM nav_point WHERE code = p2.code ORDER BY nav_date DESC LIMIT 1 OFFSET 1) AS prev_date
        FROM product p2
      )
    ) w ON w.code = p.code
    WHERE ${whereSql}
    ORDER BY ${orderSql}
    LIMIT ? OFFSET ?
  `).all(...args, limit, offset);
  return {
    total,
    page: brief ? 1 : page,
    pageSize: brief ? items.length : pageSize,
    pages: brief ? 1 : pageCount,
    sort,
    sortLocal,
    items: items.map((r) => ({ code: r.code, bank: r.bank, name: r.name || "" })),
    nav: brief ? {} : readNavForCodes(items.map((r) => r.code)),
    bankStats: db.prepare(`
      SELECT p.bank AS bank, COUNT(*) AS n,
             SUM(CASE WHEN s.code IS NOT NULL THEN 1 ELSE 0 END) AS real
      FROM product p
      LEFT JOIN nav_snapshot s ON s.code = p.code
      WHERE p.code NOT IN (SELECT code FROM product_hidden)
      GROUP BY p.bank
    `).all(),
  };
}

function saveLog(data) {
  const at = data.observer_refresh_at != null ? (parseVal(data.observer_refresh_at) || {}) : null;
  const dur = data.observer_refresh_dur != null ? (parseVal(data.observer_refresh_dur) || {}) : null;
  const fail = data.observer_fetch_fail != null ? (parseVal(data.observer_fetch_fail) || {}) : null;
  const br = data.observer_refresh_breakdown != null ? (parseVal(data.observer_refresh_breakdown) || {}) : null;
  if (at || dur || fail || br) {
    const codes = new Set([
      ...Object.keys(at || {}),
      ...Object.keys(dur || {}),
      ...Object.keys(fail || {}),
      ...Object.keys(br || {}),
    ]);
    db.prepare("DELETE FROM refresh_state").run();
    const ins = db.prepare(`INSERT INTO refresh_state(code, refreshed_at, duration_ms, failed, breakdown_json)
      VALUES(?, ?, ?, ?, ?)`);
    for (const code of codes) {
      const c = String(code).trim().toUpperCase();
      let breakdown = br ? br[code] : null;
      if (breakdown != null && typeof breakdown !== "string") breakdown = JSON.stringify(breakdown);
      ins.run(
        c,
        at && at[code] != null ? Number(at[code]) : null,
        dur && dur[code] != null ? Number(dur[code]) : null,
        fail && fail[code] ? 1 : 0,
        breakdown == null ? null : String(breakdown),
      );
    }
  }
  const resetKeys = Object.keys(data).filter((k) => k.indexOf("observer_breakdown_reset") === 0);
  if (resetKeys.length) {
    for (const row of db.prepare("SELECT key FROM app_setting WHERE key LIKE 'observer_breakdown_reset%'").all()) {
      db.prepare("DELETE FROM app_setting WHERE key = ?").run(row.key);
    }
    for (const k of resetKeys) setSetting(k, asStored(data[k]));
  }
}

function readLogData() {
  const at = {};
  const dur = {};
  const fail = {};
  const br = {};
  for (const r of db.prepare("SELECT * FROM refresh_state").all()) {
    if (r.refreshed_at != null) at[r.code] = r.refreshed_at;
    if (r.duration_ms != null) dur[r.code] = r.duration_ms;
    if (r.failed) fail[r.code] = 1;
    if (r.breakdown_json != null) {
      const parsed = parseVal(r.breakdown_json);
      br[r.code] = parsed == null ? r.breakdown_json : parsed;
    }
  }
  const data = {};
  if (Object.keys(at).length) data.observer_refresh_at = JSON.stringify(at);
  if (Object.keys(dur).length) data.observer_refresh_dur = JSON.stringify(dur);
  if (Object.keys(fail).length) data.observer_fetch_fail = JSON.stringify(fail);
  if (Object.keys(br).length) data.observer_refresh_breakdown = JSON.stringify(br);
  for (const row of db.prepare("SELECT key, value FROM app_setting WHERE key LIKE 'observer_breakdown_reset%'").all()) {
    data[row.key] = row.value;
  }
  return data;
}

export function readStateFile(kind) {
  const data = kind === "core" ? readCoreData() : kind === "nav" ? { observer_lookup_real: JSON.stringify(readNavMap()) } : readLogData();
  if (kind === "nav" && data.observer_lookup_real === "{}") {
    const n = db.prepare("SELECT COUNT(*) AS n FROM nav_snapshot").get().n;
    if (!n) data.observer_lookup_real = JSON.stringify({});
  }
  return {
    savedAt: getSetting("state." + kind + ".savedAt"),
    port: Number(getSetting("state.port") || 8766),
    kind,
    label: LABELS[kind] || kind,
    count: Object.keys(data).length,
    data,
  };
}

export function writeStateFile(kind, data, stamp, port) {
  const tx = db.transaction(() => {
    const body = data && typeof data === "object" ? data : {};
    if (kind === "core") saveCore(body);
    else if (kind === "nav") saveNav(body);
    else if (kind === "log") saveLog(body);
    setSetting("state." + kind + ".savedAt", stamp || new Date().toISOString());
    if (port) setSetting("state.port", String(port));
  });
  tx();
  return readStateFile(kind);
}

export function clearRefreshLogs() {
  db.prepare("DELETE FROM refresh_state").run();
  for (const row of db.prepare("SELECT key FROM app_setting WHERE key LIKE 'observer_breakdown_reset%'").all()) {
    db.prepare("DELETE FROM app_setting WHERE key = ?").run(row.key);
  }
  setSetting("state.log.savedAt", new Date().toISOString());
}

export function readLedger() {
  const holdings = db.prepare("SELECT * FROM holding").all().map((r) => ({
    holdingId: r.holding_id,
    productId: r.product_id || "",
    productCode: r.product_code || "",
    productName: r.product_name || "",
    agencyName: r.agency_name || "",
    productCategory: r.product_category || "",
    trades: parseVal(r.trades_json) || [],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
  const aliases = parseVal(getSetting("ledger.aliases"));
  const trades = parseVal(getSetting("ledger.trades"));
  return {
    version: Number(getSetting("ledger.version") || 1),
    holdings,
    aliases: aliases && typeof aliases === "object" ? aliases : {},
    savedAt: getSetting("ledger.saved_at"),
    rev: Number(getSetting("ledger.rev") || 0),
    trades: Array.isArray(trades) ? trades : undefined,
  };
}

export function writeLedger(d) {
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM holding").run();
    const ins = db.prepare(`INSERT INTO holding(
      holding_id, product_id, product_code, product_name, agency_name, product_category, trades_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const h of (d && d.holdings) || []) {
      if (!h) continue;
      const id = String(h.holdingId || h.holding_id || "");
      if (!id) continue;
      ins.run(
        id,
        String(h.productId || h.product_id || ""),
        String(h.productCode || h.product_code || ""),
        String(h.productName || h.product_name || ""),
        String(h.agencyName || h.agency_name || ""),
        String(h.productCategory || h.product_category || ""),
        JSON.stringify(h.trades || []),
        Number(h.createdAt || h.created_at || Date.now()),
        Number(h.updatedAt || h.updated_at || Date.now()),
      );
    }
    setSetting("ledger.version", String((d && d.version) || 1));
    setSetting("ledger.rev", String((d && d.rev) || 0));
    setSetting("ledger.saved_at", (d && d.savedAt) || "");
    setSetting("ledger.aliases", JSON.stringify((d && d.aliases) || {}));
    if (d && Array.isArray(d.trades)) setSetting("ledger.trades", JSON.stringify(d.trades));
  });
  tx();
  return true;
}

export function auxGet(namespace, code) {
  const row = db.prepare("SELECT value FROM aux_map WHERE namespace = ? AND code = ?").get(namespace, code);
  return row ? row.value : "";
}
export function auxSet(namespace, code, value) {
  db.prepare("INSERT INTO aux_map(namespace, code, value) VALUES(?, ?, ?) ON CONFLICT(namespace, code) DO UPDATE SET value = excluded.value")
    .run(namespace, String(code), String(value));
}
export function auxObject(namespace) {
  const out = {};
  for (const r of db.prepare("SELECT code, value FROM aux_map WHERE namespace = ?").all(namespace)) out[r.code] = r.value;
  return out;
}

export function readPidMap() {
  const byCode = auxObject("ledger_pid");
  const byId = {};
  for (const code of Object.keys(byCode)) {
    byCode[code] = Number(byCode[code]);
    byId[String(byCode[code])] = code;
  }
  return { byCode, byId, next: Number(getSetting("ledger_pid.next") || 100001) };
}
export function savePidMap(m) {
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM aux_map WHERE namespace = 'ledger_pid'").run();
    for (const code of Object.keys((m && m.byCode) || {})) auxSet("ledger_pid", code, m.byCode[code]);
    setSetting("ledger_pid.next", String((m && m.next) || 100001));
  });
  tx();
}

export function appendBocLog(entry) {
  const e = entry || {};
  db.prepare(`INSERT INTO boc_sync_log(
    ran_at, ok, source, total_count, pages, fetched, added, updated, removed_stale,
    skipped_same, skipped_other, skipped_hidden, invalid, elapsed_ms, error, note, detail_json
  ) VALUES (
    @ran_at, @ok, @source, @total_count, @pages, @fetched, @added, @updated, @removed_stale,
    @skipped_same, @skipped_other, @skipped_hidden, @invalid, @elapsed_ms, @error, @note, @detail_json
  )`).run({
    ran_at: e.at || e.ran_at || new Date().toISOString(),
    ok: e.ok ? 1 : 0,
    source: e.source || "",
    total_count: numOrNull(e.total),
    pages: numOrNull(e.pages),
    fetched: numOrNull(e.fetched),
    added: numOrNull(e.added),
    updated: numOrNull(e.updated != null ? e.updated : e.renamed),
    removed_stale: numOrNull(e.removedStale != null ? e.removedStale : e.removedHistory),
    skipped_same: numOrNull(e.skippedSame),
    skipped_other: numOrNull(e.skippedOther),
    skipped_hidden: numOrNull(e.skippedHidden),
    invalid: numOrNull(e.invalid),
    elapsed_ms: numOrNull(e.elapsedMs),
    error: e.error || null,
    note: e.note || "",
    detail_json: JSON.stringify({
      pageErrors: e.pageErrors || [],
      addedSample: e.addedSample || [],
      updatedSample: e.updatedSample || e.renamedSample || [],
      removedSample: e.removedSample || [],
    }),
  });
}

function importJsonFile(file) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return null; }
}

function importAuxJson(namespace, file) {
  if (db.prepare("SELECT COUNT(*) AS n FROM aux_map WHERE namespace = ?").get(namespace).n) return;
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) return;
  try {
    const obj = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    if (obj.byCode && obj.byId) return;
    for (const code of Object.keys(obj)) {
      if (obj[code] == null || typeof obj[code] === "object") continue;
      auxSet(namespace, code, obj[code]);
    }
  } catch (e) {}
}

function migrateFromJson() {
  if (getSetting("migrated_json") === "1") return;
  if (db.prepare("SELECT COUNT(*) AS n FROM product").get().n > 0) {
    setSetting("migrated_json", "1");
    return;
  }
  const tx = db.transaction(() => {
    const core = importJsonFile("产品数据.json");
    if (core && core.data) saveCore(core.data);
    const nav = importJsonFile("净值数据.json");
    if (nav && nav.data) saveNav(nav.data);
    const log = importJsonFile("运行日志.json");
    if (log && log.data) saveLog(log.data);
    const ledger = importJsonFile("台账数据.json");
    if (ledger && typeof ledger === "object") writeLedger(ledger);
    const pidFile = path.join(ROOT, "_ledger_app", "product-id-map.json");
    if (fs.existsSync(pidFile)) {
      try {
        const m = JSON.parse(fs.readFileSync(pidFile, "utf8"));
        if (m && m.byCode) savePidMap(m);
      } catch (e) {}
    }
    importAuxJson("ceb_access", "scrape/ceb_eoap_access.json");
    importAuxJson("comm_share", "scrape/comm_share.json");
    const logFile = path.join(ROOT, "中行产品库日志.jsonl");
    if (fs.existsSync(logFile) && !db.prepare("SELECT COUNT(*) AS n FROM boc_sync_log").get().n) {
      for (const line of fs.readFileSync(logFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { appendBocLog(JSON.parse(line)); } catch (e) {}
      }
    }
    const stamp = (core && core.savedAt) || new Date().toISOString();
    setSetting("state.core.savedAt", (core && core.savedAt) || stamp);
    setSetting("state.nav.savedAt", (nav && nav.savedAt) || stamp);
    setSetting("state.log.savedAt", (log && log.savedAt) || stamp);
    if (core && core.port) setSetting("state.port", String(core.port));
    setSetting("migrated_json", "1");
  });
  tx();
  const n = db.prepare("SELECT COUNT(*) AS n FROM product").get().n;
  const pts = db.prepare("SELECT COUNT(*) AS n FROM nav_point").get().n;
  console.log("[db] 已从 JSON 导入 wealth.sqlite：产品 " + n + "，净值点 " + pts);
}

migrateFromJson();
