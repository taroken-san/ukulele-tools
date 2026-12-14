/**
 * 教室カレンダー 共有保存（Googleログイン版）
 *
 * 使い方（試験用のスプレッドシートに「拡張機能 → Apps Script」で作ったプロジェクトに貼る）
 *   スクリプトプロパティ（プロジェクトの設定 → スクリプト プロパティ）
 *     GOOGLE_CLIENT_ID … OAuthクライアントID（ウェブアプリケーション）
 *     ADMIN_EMAILS     … 管理者として入れるGoogleアカウントのメール（カンマ区切り）。
 *                        講師マスタにメールが無くても管理者として入れる（締め出し防止）。
 *     SESSION_DAYS     … ログインを保つ日数（省略時 30）
 *   デプロイ：ウェブアプリ／次のユーザーとして実行＝自分／アクセスできるユーザー＝全員
 *
 * しくみ
 *   - ページはGoogleログインで受け取ったIDトークンを action:"login" で送る。
 *     ここでGoogleに確かめ、講師マスタ（teachers[].email）か ADMIN_EMAILS に載っている人だけ通す。
 *   - 通した人にはこのGASが発行するログイン鍵（session）を返す。以後の読み込み・保存はこの鍵で行う。
 *     鍵はハッシュにしてスクリプトプロパティに保存し、毎回、講師マスタで役割を引き直す
 *     （名簿から外せば次の操作から入れない）。
 *   - 読み込み：管理者・スケジュール担当は全部。講師は自分の予定は詳細、他の講師の枠は「使用中」
 *     （日付・時刻・教室だけ）。PINは返さない。メールは管理者にだけ返す。
 *   - 保存：講師は自分の予定だけ追加・変更・削除できる（他は保存先の内容をそのまま残す）。
 *     同時保存は LockService で一列にし、版（updatedAt）が違えば conflict。
 *     この保存で新しく生まれる教室・講師の重なりは double_booking で拒否する。
 */

var STORE_SHEET = "_store";
var CHUNK = 40000;
var COLLECTIONS = ["events", "recurringClasses", "teachers", "rooms", "classTypes", "categories"];
var ROLES = ["admin", "scheduler", "teacher"];
var STATUSES = ["tentative", "confirmed", "cancelled", "makeup", "trial"];
var SESSION_PREFIX = "sess_";

function doGet() {
  return json_({ ok: true, service: "classroom-calendar", auth: "google" });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (err) {
    return json_({ ok: false, error: "bad_request" });
  }
  try {
    return json_(handle_(req));
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: "server_error" });
  }
}

function handle_(req) {
  var action = String(req.action || "");
  if (action === "login") return login_(req);
  var auth = authenticate_(req.session);
  if (!auth.ok) return auth;
  if (action === "logout") {
    deleteSession_(req.session);
    return { ok: true };
  }
  if (action === "load") return load_(auth.user);
  if (action === "save") return save_(auth.user, req);
  return { ok: false, error: "bad_request" };
}

/* ---------- ログイン ---------- */

function login_(req) {
  var clientId = prop_("GOOGLE_CLIENT_ID");
  if (!clientId) return { ok: false, error: "server_not_configured" };
  var email = verifyIdToken_(String(req.idToken || ""), clientId);
  if (!email) return { ok: false, error: "bad_id_token" };
  var user = resolveStaff_(email, readStore_());
  if (!user) return { ok: false, error: "not_staff", email: email };
  cleanupSessions_();
  var token = Utilities.getUuid() + Utilities.getUuid();
  var days = Number(prop_("SESSION_DAYS")) || 30;
  var exp = Date.now() + days * 24 * 3600 * 1000;
  PropertiesService.getScriptProperties().setProperty(sessionKey_(token), JSON.stringify({ email: email, exp: exp }));
  return { ok: true, session: token, expiresAt: new Date(exp).toISOString(), me: publicUser_(user) };
}

function verifyIdToken_(idToken, clientId) {
  if (!idToken || idToken.length > 4096) return null;
  var res = UrlFetchApp.fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return null;
  var p;
  try { p = JSON.parse(res.getContentText()); } catch (err) { return null; }
  if (p.aud !== clientId) return null;
  if (p.iss !== "accounts.google.com" && p.iss !== "https://accounts.google.com") return null;
  if (!(Number(p.exp) * 1000 > Date.now())) return null;
  if (!(p.email_verified === true || p.email_verified === "true")) return null;
  return normEmail_(p.email);
}

function authenticate_(session) {
  if (!session || typeof session !== "string") return { ok: false, error: "auth_required" };
  var props = PropertiesService.getScriptProperties();
  var key = sessionKey_(session);
  var raw = props.getProperty(key);
  if (!raw) return { ok: false, error: "session_expired" };
  var s;
  try { s = JSON.parse(raw); } catch (err) { s = null; }
  if (!s || !(s.exp > Date.now())) {
    props.deleteProperty(key);
    return { ok: false, error: "session_expired" };
  }
  var user = resolveStaff_(s.email, readStore_());
  if (!user) return { ok: false, error: "not_staff", email: s.email };
  return { ok: true, user: user };
}

function deleteSession_(session) {
  if (session) PropertiesService.getScriptProperties().deleteProperty(sessionKey_(session));
}

function cleanupSessions_() {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf(SESSION_PREFIX) !== 0) return;
    var s;
    try { s = JSON.parse(all[k]); } catch (err) { s = null; }
    if (!s || !(s.exp > now)) props.deleteProperty(k);
  });
}

function sessionKey_(token) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token), Utilities.Charset.UTF_8);
  return SESSION_PREFIX + bytes.map(function (b) { return ((b & 0xff) + 0x100).toString(16).slice(1); }).join("");
}

// 講師マスタ（teachers[].email）で役割を決める。載っていなければ ADMIN_EMAILS を見る。
function resolveStaff_(email, store) {
  email = normEmail_(email);
  if (!email) return null;
  var teachers = (store && store.teachers) || [];
  for (var i = 0; i < teachers.length; i++) {
    var t = teachers[i];
    if (normEmail_(t.email) === email && t.active !== false) {
      return { email: email, id: t.id, name: t.name || "", role: ROLES.indexOf(t.role) >= 0 ? t.role : "teacher" };
    }
  }
  var admins = String(prop_("ADMIN_EMAILS") || "").split(",").map(normEmail_).filter(String);
  if (admins.indexOf(email) >= 0) {
    var adminRecord = teachers.filter(function (t) { return t.id === "admin"; })[0];
    return { email: email, id: adminRecord ? "admin" : "__owner", name: adminRecord ? adminRecord.name || "管理者" : "管理者", role: "admin" };
  }
  return null;
}

function publicUser_(user) {
  return { id: user.id, name: user.name, role: user.role, email: user.email };
}

/* ---------- 読み込み ---------- */

function load_(user) {
  var store = readStore_();
  if (!store) return { ok: false, error: "store_empty", canInitialize: user.role === "admin" };
  return { ok: true, data: viewFor_(store, user), me: publicUser_(user) };
}

function isManager_(user) {
  return user.role === "admin" || user.role === "scheduler";
}

// 役割ごとに見せる範囲へ削る。
function viewFor_(store, user) {
  var out = { updatedAt: store.updatedAt };
  out.rooms = clone_(store.rooms || []);
  out.classTypes = clone_(store.classTypes || []);
  out.categories = clone_(store.categories || []);
  out.teachers = (store.teachers || []).map(function (t) {
    var c = clone_(t);
    delete c.pin;
    if (user.role !== "admin") delete c.email;
    return c;
  });
  if (isManager_(user)) {
    out.events = clone_(store.events || []);
    out.recurringClasses = clone_(store.recurringClasses || []);
    return out;
  }
  out.events = [];
  (store.events || []).forEach(function (e) {
    if (e.teacherId === user.id) out.events.push(clone_(e));
    else if (e.status !== "cancelled") out.events.push(busyEvent_(e));
  });
  out.recurringClasses = (store.recurringClasses || []).map(function (r) {
    return r.teacherId === user.id ? clone_(r) : busyRecurring_(r);
  });
  return out;
}

function busyEvent_(e) {
  return { id: e.id, date: e.date, start: e.start, end: e.end, roomId: e.roomId, status: e.status, busy: true, updatedAt: e.updatedAt };
}

function busyRecurring_(r) {
  return { id: r.id, weekPattern: r.weekPattern, weekday: r.weekday, roomId: r.roomId, start: r.start, end: r.end, active: r.active, busy: true, updatedAt: r.updatedAt };
}

/* ---------- 保存 ---------- */

function save_(user, req) {
  var cand = req.data;
  var bad = validateData_(cand);
  if (bad) return { ok: false, error: "bad_data", detail: bad };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: "busy" };
  try {
    var stored = readStore_();
    var next;
    if (!stored) {
      if (user.role !== "admin") return { ok: false, error: "forbidden", detail: "最初の登録は管理者だけができます" };
      if (hasBusy_(cand)) return { ok: false, error: "bad_data", detail: "使用中の枠が含まれています" };
      next = sanitizeAll_(cand);
    } else {
      if (String(req.baseUpdatedAt || "") !== String(stored.updatedAt || "")) return { ok: false, error: "conflict" };
      next = user.role === "teacher" ? applyTeacher_(stored, cand, user) : applyManager_(stored, cand, user);
      if (next.error) return { ok: false, error: next.error, detail: next.detail };
      var bulk = user.role === "admin" && req.bulkReplace === true;
      if (!bulk) {
        var added = newConflicts_(next.events, stored.events);
        if (added.length) {
          return { ok: false, error: "double_booking", conflicts: added.slice(0, 5).map(function (c) { return describeConflict_(c, user); }), count: added.length };
        }
      }
    }
    next.updatedAt = nextVersion_(stored && stored.updatedAt);
    writeStore_(next);
    return { ok: true, savedAt: next.updatedAt, data: viewFor_(next, user) };
  } finally {
    lock.releaseLock();
  }
}

function applyManager_(stored, cand, user) {
  if (hasBusy_(cand)) return { error: "bad_data", detail: "使用中の枠が含まれています。読み込み直してください" };
  var next = sanitizeAll_(cand);
  var storedTeachers = indexById_(stored.teachers || []);
  if (user.role === "admin") {
    // メールと役割を変えられるのは管理者だけ。自分を名簿から外しても ADMIN_EMAILS で入れる。
    next.teachers = next.teachers.map(function (t) {
      t.email = normEmail_(t.email);
      if (t.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t.email)) t.email = "";
      if (ROLES.indexOf(t.role) < 0) t.role = "teacher";
      return t;
    });
    var seen = {};
    for (var i = 0; i < next.teachers.length; i++) {
      var em = next.teachers[i].email;
      if (!em) continue;
      if (seen[em]) return { error: "bad_data", detail: "同じGoogleメールが2人に登録されています" };
      seen[em] = true;
    }
  } else {
    // スケジュール担当：名前と有効・無効だけ。メール・役割は保存先の値を残し、講師は消せない。
    var candTeachers = indexById_(next.teachers);
    var merged = (stored.teachers || []).map(function (s) {
      var c = candTeachers[s.id];
      var t = clone_(s);
      delete t.pin;
      if (c) {
        t.name = c.name;
        t.active = c.active;
        t.updatedAt = c.updatedAt;
      }
      return t;
    });
    next.teachers.forEach(function (c) {
      if (storedTeachers[c.id]) return;
      var t = clone_(c);
      t.role = "teacher";
      t.email = "";
      merged.push(t);
    });
    next.teachers = merged;
  }
  return next;
}

function applyTeacher_(stored, cand, user) {
  var storedById = indexById_(stored.events || []);
  var candById = indexById_(cand.events || []);
  var rooms = indexById_(stored.rooms || []);
  var out = [];
  var storedEvents = stored.events || [];
  for (var i = 0; i < storedEvents.length; i++) {
    var s = storedEvents[i];
    if (s.teacherId !== user.id) { out.push(s); continue; }
    var c = candById[s.id];
    if (!c) continue; // 自分の予定の削除
    if (c.busy) { out.push(s); continue; }
    if (c.teacherId !== user.id) return { error: "forbidden", detail: "自分の予定を他の講師の予定には変えられません" };
    var bad = checkEvent_(c, rooms);
    if (bad) return { error: "bad_data", detail: bad };
    out.push(sanitizeRecord_(c));
  }
  var candEvents = cand.events || [];
  for (var j = 0; j < candEvents.length; j++) {
    var e = candEvents[j];
    var prev = storedById[e.id];
    if (prev) {
      if (prev.teacherId !== user.id && !e.busy) return { error: "forbidden", detail: "他の講師の予定は変更できません" };
      continue;
    }
    if (e.busy) continue; // 保存先で消えた他の講師の枠
    if (e.teacherId !== user.id) return { error: "forbidden", detail: "他の講師の予定は追加できません" };
    var bad2 = checkEvent_(e, rooms);
    if (bad2) return { error: "bad_data", detail: bad2 };
    out.push(sanitizeRecord_(e));
  }
  var next = clone_(stored);
  next.events = out;
  return next;
}

function checkEvent_(e, rooms) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ""))) return "日付の形式が違います";
  if (!/^\d{2}:\d{2}$/.test(String(e.start || "")) || !/^\d{2}:\d{2}$/.test(String(e.end || ""))) return "時刻の形式が違います";
  if (minutes_(e.start) >= minutes_(e.end)) return "終了時刻が開始より前です";
  if (!rooms[e.roomId]) return "教室が見つかりません";
  if (STATUSES.indexOf(e.status) < 0) return "状態の値が違います";
  return "";
}

function sanitizeAll_(d) {
  var out = { updatedAt: d.updatedAt };
  COLLECTIONS.forEach(function (k) {
    out[k] = (d[k] || []).map(sanitizeRecord_);
  });
  out.teachers.forEach(function (t) { delete t.pin; });
  return out;
}

function sanitizeRecord_(r) {
  var c = clone_(r);
  delete c.busy;
  Object.keys(c).forEach(function (k) {
    if (typeof c[k] === "string" && c[k].length > 2000) c[k] = c[k].slice(0, 2000);
  });
  return c;
}

function hasBusy_(d) {
  return ["events", "recurringClasses"].some(function (k) {
    return (d[k] || []).some(function (r) { return r && r.busy; });
  });
}

function validateData_(d) {
  if (!d || typeof d !== "object") return "データがありません";
  for (var i = 0; i < COLLECTIONS.length; i++) {
    var list = d[COLLECTIONS[i]];
    if (!Array.isArray(list)) return COLLECTIONS[i] + " がありません";
    var ids = {};
    for (var j = 0; j < list.length; j++) {
      var r = list[j];
      if (!r || typeof r.id !== "string" || !r.id || r.id.length > 200) return COLLECTIONS[i] + " にIDの無い行があります";
      if (ids[r.id]) return COLLECTIONS[i] + " にIDの重複があります";
      ids[r.id] = true;
    }
  }
  if (!d.rooms.length) return "教室がありません";
  return "";
}

/* ---------- 重なり ---------- */

function minutes_(t) {
  var p = String(t).split(":");
  return Number(p[0]) * 60 + Number(p[1]);
}

function overlaps_(a, b) {
  return a.date === b.date && a.status !== "cancelled" && b.status !== "cancelled" &&
    minutes_(a.start) < minutes_(b.end) && minutes_(b.start) < minutes_(a.end);
}

function conflictsFor_(events) {
  var by = {};
  (events || []).forEach(function (e) { (by[e.date] = by[e.date] || []).push(e); });
  var out = [];
  Object.keys(by).forEach(function (date) {
    var list = by[date];
    for (var i = 0; i < list.length; i++) {
      for (var j = i + 1; j < list.length; j++) {
        var a = list[i], b = list[j];
        if (!overlaps_(a, b)) continue;
        if (a.roomId === b.roomId) out.push({ type: "room", a: a, b: b });
        if (a.teacherId && b.teacherId && a.teacherId === b.teacherId) out.push({ type: "teacher", a: a, b: b });
      }
    }
  });
  return out;
}

function conflictKey_(c) {
  return [c.type].concat([c.a.id, c.b.id].sort()).join("|");
}

// 保存先に無かった重なり（この保存で新しく生まれる重なり）だけを返す。
function newConflicts_(events, before) {
  var had = {};
  conflictsFor_(before).forEach(function (c) { had[conflictKey_(c)] = true; });
  return conflictsFor_(events).filter(function (c) { return !had[conflictKey_(c)]; });
}

function describeConflict_(c, user) {
  // 講師には相手の講師名・クラス名を出さない。
  var d = { type: c.type, date: c.a.date, roomId: c.a.roomId, a: { start: c.a.start, end: c.a.end }, b: { start: c.b.start, end: c.b.end } };
  if (isManager_(user)) {
    d.a.id = c.a.id;
    d.b.id = c.b.id;
  }
  return d;
}

/* ---------- 保存先（このスプレッドシートの _store シート） ---------- */

function storeSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(STORE_SHEET) || ss.insertSheet(STORE_SHEET);
}

// A1=版, B1=分割数, C1=使っている列（1=A列 / 3=C列）, その列の2行目以降=JSONを分割した文字列。
// 先頭の ~ は数式・数値に化けないための印。書き込みは使っていない方の列に行い、最後に1行目を切り替える
// （途中で失敗しても前の版が読める）。
function readStore_() {
  var sh = storeSheet_();
  var head = sh.getRange(1, 1, 1, 3).getValues()[0];
  var n = Number(head[1]) || 0;
  if (!n) return null;
  var col = Number(head[2]) === 3 ? 3 : 1;
  var parts = sh.getRange(2, col, n, 1).getValues().map(function (row) { return String(row[0]).slice(1); });
  return JSON.parse(parts.join(""));
}

function writeStore_(data) {
  var sh = storeSheet_();
  var raw = JSON.stringify(data);
  var parts = [];
  for (var i = 0; i < raw.length; i += CHUNK) parts.push(["~" + raw.slice(i, i + CHUNK)]);
  var head = sh.getRange(1, 1, 1, 3).getValues()[0];
  var oldN = Number(head[1]) || 0;
  var cur = Number(head[2]) === 3 ? 3 : 1;
  var col = !oldN ? 1 : (cur === 1 ? 3 : 1);
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, col, last - 1, 1).clearContent();
  sh.getRange(2, col, parts.length, 1).setValues(parts);
  SpreadsheetApp.flush();
  sh.getRange(1, 1, 1, 3).setValues([["~" + data.updatedAt, parts.length, col]]);
  SpreadsheetApp.flush();
}

function nextVersion_(prev) {
  var now = Date.now();
  var p = Date.parse(prev || "") || 0;
  return new Date(Math.max(now, p + 1)).toISOString();
}

/* ---------- 小物 ---------- */

function prop_(k) {
  return PropertiesService.getScriptProperties().getProperty(k);
}

function normEmail_(e) {
  return String(e || "").trim().toLowerCase();
}

function indexById_(list) {
  var m = {};
  (list || []).forEach(function (r) { if (r && r.id) m[r.id] = r; });
  return m;
}

function clone_(o) {
  return JSON.parse(JSON.stringify(o));
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
