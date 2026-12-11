import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, sendPasswordResetEmail,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, getDocs, collection, query, where, orderBy, limit,
  runTransaction, writeBatch, serverTimestamp, updateDoc, addDoc,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig as localConfig } from "./firebase-config.js";
import { VERSION } from "./version.js";

// Firebase Hosting에 배포하면 /__/firebase/init.json 에서 프로젝트 연결 정보를 자동으로 받는다.
// (다른 곳에서 열 때는 firebase-config.js 값을 사용)
let firebaseConfig = localConfig;
try {
  const r = await fetch("/__/firebase/init.json");
  if (r.ok) firebaseConfig = await r.json();
} catch (_) { /* firebase-config.js 사용 */ }

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// ── 상수·도우미 ─────────────────────────────────────────
const TYPE_LABEL = { IN: "입고", OUT: "출고", ADJ: "재고조정", CANCEL: "취소" };
const KIND_LABEL = { supplier: "매입처", customer: "출고처", both: "매입·출고" };
const ROLE_LABEL = { pending: "승인 대기", staff: "담당자", admin: "관리자" };
const PAGE = 50;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
const fmtQ = (m) => ((m || 0) / 1000).toLocaleString("ko-KR", { maximumFractionDigits: 3 });
const fmtSigned = (m) => (m > 0 ? "+" : "") + fmtQ(m);
const fmtW = (v) => Math.round(v || 0).toLocaleString("ko-KR");
const shortId = (id) => id.slice(0, 6);

class AppError extends Error {}

// "12.5" → 12500 (1/1000 단위 정수). 소수점 셋째 자리까지 허용
function toMilli(s, label, { allowZero = false } = {}) {
  const v = String(s ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,3})?$/.test(v)) throw new AppError(`${label}은(는) 0 이상의 숫자로, 소수점 셋째 자리까지 입력하세요.`);
  const m = Math.round(Number(v) * 1000);
  if (!allowZero && m <= 0) throw new AppError(`${label}은(는) 0보다 커야 합니다.`);
  if (m > 1e14) throw new AppError(`${label} 값이 너무 큽니다.`);
  return m;
}
function toMoney(s, label) {
  const v = String(s ?? "").replace(/,/g, "").trim();
  if (v === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new AppError(`${label}은(는) 0 이상의 숫자로 입력하세요.`);
  return Number(v);
}

function flash(msg, kind = "ok") {
  const box = $("#flash");
  const el = document.createElement("div");
  el.className = `flash ${kind}`;
  el.textContent = msg;
  box.prepend(el);
  setTimeout(() => el.remove(), kind === "err" ? 9000 : 5000);
}
function errMsg(e) {
  if (e instanceof AppError) return e.message;
  const code = e?.code || "";
  const map = {
    "permission-denied": "권한이 없거나 허용되지 않는 변경입니다. (재고가 바뀌었을 수 있으니 새로 고친 뒤 다시 시도하세요)",
    "aborted": "다른 사용자가 같은 품목을 동시에 처리하고 있습니다. 다시 시도하세요.",
    "failed-precondition": "다른 사용자가 같은 품목을 동시에 처리하고 있습니다. 다시 시도하세요.",
    "unavailable": "서버에 연결할 수 없습니다. 인터넷 연결을 확인하세요.",
    "auth/invalid-credential": "이메일 또는 비밀번호가 맞지 않습니다.",
    "auth/invalid-email": "이메일 형식이 올바르지 않습니다.",
    "auth/email-already-in-use": "이미 가입된 이메일입니다.",
    "auth/weak-password": "비밀번호는 6자 이상이어야 합니다.",
    "auth/too-many-requests": "시도가 너무 많습니다. 잠시 후 다시 시도하세요.",
  };
  console.error(e);
  return map[code] || `오류가 발생했습니다: ${e?.message || e}`;
}
async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { flash(errMsg(e), "err"); } finally { if (btn) btn.disabled = false; }
}

// ── 상태 ────────────────────────────────────────────────
let me = null; // { uid, name, email, role, active }
const isAdmin = () => me?.role === "admin";

async function loadItems({ activeOnly = false } = {}) {
  const snap = await getDocs(collection(db, "items"));
  let items = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.code.localeCompare(b.code));
  if (activeOnly) items = items.filter((i) => i.active);
  return items;
}
async function loadPartners({ activeOnly = true } = {}) {
  const snap = await getDocs(collection(db, "partners"));
  let ps = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.name.localeCompare(b.name, "ko"));
  if (activeOnly) ps = ps.filter((p) => p.active);
  return ps;
}
async function loadTxnsByDate(from, to) {
  const cons = [];
  if (from) cons.push(where("date", ">=", from));
  if (to) cons.push(where("date", "<=", to));
  const snap = await getDocs(query(collection(db, "txns"), ...cons, orderBy("date", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
}

// ── 입출고 처리 (트랜잭션) ────────────────────────────────
async function createTxn({ type, code, qtyM, date, unitPrice, partner, memo }) {
  const itemRef = doc(db, "items", code);
  const txnRef = doc(collection(db, "txns"));
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(itemRef);
    if (!snap.exists()) throw new AppError("품목을 찾을 수 없습니다.");
    const it = snap.data();
    const cur = it.stockM || 0;
    let delta;
    memo = (memo || "").trim();
    if (type === "IN") {
      if (!it.active) throw new AppError("사용 중지된 품목입니다.");
      delta = qtyM;
    } else if (type === "OUT") {
      if (!it.active) throw new AppError("사용 중지된 품목입니다.");
      if (qtyM > cur) throw new AppError(`재고가 부족합니다. ${code} 현재 재고 ${fmtQ(cur)} ${it.unit}, 출고 요청 ${fmtQ(qtyM)} ${it.unit}`);
      delta = -qtyM;
    } else if (type === "ADJ") {
      if (!memo) throw new AppError("재고조정은 사유를 반드시 입력해야 합니다.");
      delta = qtyM - cur;
      if (delta === 0) throw new AppError("실사 수량이 장부 재고와 같아 조정할 내용이 없습니다.");
      memo = `[장부 ${fmtQ(cur)} → 실사 ${fmtQ(qtyM)}] ${memo}`;
    } else throw new AppError("알 수 없는 구분입니다.");
    const after = cur + delta;
    tx.set(txnRef, {
      date, itemCode: code, itemName: it.name, unit: it.unit, type, qtyM: delta, stockAfterM: after,
      unitPrice: unitPrice ?? it.unitPrice ?? 0,
      partnerId: partner?.id || "", partnerName: partner?.name || "",
      userUid: me.uid, userName: me.name, memo: memo.slice(0, 300),
      refId: "", canceled: false, cancelId: "", createdAt: serverTimestamp(),
    });
    tx.update(itemRef, { stockM: after, lastTxnId: txnRef.id });
    return { after, it, delta };
  });
}

async function cancelTxn(id, reason) {
  const oRef = doc(db, "txns", id);
  const cRef = doc(collection(db, "txns"));
  return runTransaction(db, async (tx) => {
    const o = await tx.get(oRef);
    if (!o.exists()) throw new AppError("거래를 찾을 수 없습니다.");
    const od = o.data();
    if (od.type === "CANCEL") throw new AppError("취소 기록은 다시 취소할 수 없습니다.");
    if (od.canceled) throw new AppError("이미 취소된 거래입니다.");
    const iRef = doc(db, "items", od.itemCode);
    const i = await tx.get(iRef);
    const after = (i.data().stockM || 0) - od.qtyM;
    if (after < 0) throw new AppError(`이 거래를 취소하면 재고가 ${fmtQ(after)}(으)로 내려가므로 취소할 수 없습니다. 이후 출고 건을 먼저 확인하세요.`);
    tx.set(cRef, {
      // 취소 기록은 원 거래와 같은 일자로 남겨 기준일 재고·월별 집계가 맞게 나오도록 한다.
      date: od.date, itemCode: od.itemCode, itemName: od.itemName, unit: od.unit, type: "CANCEL",
      qtyM: -od.qtyM, stockAfterM: after, unitPrice: od.unitPrice,
      partnerId: od.partnerId, partnerName: od.partnerName, userUid: me.uid, userName: me.name,
      memo: `#${shortId(id)} ${TYPE_LABEL[od.type]} 취소(${today()}): ${reason}`.slice(0, 300),
      refId: id, canceled: false, cancelId: "", createdAt: serverTimestamp(),
    });
    tx.update(oRef, { canceled: true, cancelId: cRef.id });
    tx.update(iRef, { stockM: after, lastTxnId: cRef.id });
  });
}

// ── 화면 공통 ────────────────────────────────────────────
function renderTop() {
  const top = $("#top");
  const show = !!me && ["staff", "admin"].includes(me.role) && me.active;
  document.body.classList.toggle("with-side", show);
  if (!show) { top.hidden = true; return; }
  top.hidden = false;
  const link = (href, label) => `<a href="${href}" data-path="${href.slice(1)}">${label}</a>`;
  top.innerHTML = `
    <a class="brand" href="#/">자재관리</a>
    <nav>
      ${link("#/", "재고 현황")}${link("#/txn/IN", "입고")}${link("#/txn/OUT", "출고")}
      ${isAdmin() ? link("#/txn/ADJ", "재고조정") : ""}
      ${link("#/history", "입출고 내역")}${link("#/monthly", "월별 집계")}${link("#/partners", "거래처")}
      ${isAdmin() ? link("#/items", "품목") + link("#/users", "사용자") : ""}
    </nav>
    <div class="who"><a href="#/me">${esc(me.name)}${isAdmin() ? " (관리자)" : ""}</a>
      <button class="link" id="logout">로그아웃</button>
      <span class="ver">v${VERSION}</span></div>`;
  $("#logout").onclick = () => signOut(auth);
  markActiveMenu();
}

// 사이드 메뉴에서 지금 보고 있는 화면을 표시
function markActiveMenu() {
  const path = (location.hash.slice(1) || "/").split("?")[0] || "/";
  $$("#top nav a").forEach((a) => a.classList.toggle("on", a.dataset.path === path));
}

function txnTable(rows, { showCancel = false } = {}) {
  if (!rows.length) return '<table><tbody><tr><td class="muted center">내역이 없습니다.</td></tr></tbody></table>';
  return `<table><thead><tr><th>번호</th><th>일자</th><th>구분</th><th>품목</th><th class="r">수량</th><th class="r">처리 후 재고</th>
    <th class="r">단가</th><th class="r">금액</th><th>거래처</th><th>담당자</th><th>비고</th>${showCancel ? "<th></th>" : ""}</tr></thead><tbody>
    ${rows.map((t) => `<tr class="${t.canceled ? "canceled" : ""}">
      <td class="id">${shortId(t.id)}</td><td class="nowrap">${esc(t.date)}</td>
      <td><span class="tag t-${t.type}">${TYPE_LABEL[t.type]}</span></td>
      <td>${esc(t.itemCode)} ${esc(t.itemName)}</td>
      <td class="r ${t.qtyM < 0 ? "minus" : "plus"}">${fmtSigned(t.qtyM)} ${esc(t.unit)}</td>
      <td class="r">${fmtQ(t.stockAfterM)}</td>
      <td class="r">${fmtW(t.unitPrice)}</td><td class="r">${t.type === "IN" || t.type === "OUT" ? fmtW(amountOf(t)) : ""}</td><td>${esc(t.partnerName)}</td><td>${esc(t.userName)}</td>
      <td>${esc(t.memo)}${t.canceled ? ' <span class="tag gray">취소됨</span>' : ""}</td>
      ${showCancel ? `<td>${isAdmin() && !t.canceled && t.type !== "CANCEL" ? `<button class="small danger" data-cancel="${t.id}">취소</button>` : ""}</td>` : ""}
    </tr>`).join("")}</tbody></table>`;
}

const amountOf = (t) => (Math.abs(t.qtyM) / 1000) * (t.unitPrice || 0);

// 일자별 · 품목별 / 거래처별 입고·출고 금액 집계 (취소된 거래와 재고조정·취소 기록은 제외)
function dailySummary(rows) {
  const byDate = new Map();
  for (const t of rows) {
    if (t.canceled || (t.type !== "IN" && t.type !== "OUT")) continue;
    const d = byDate.get(t.date) ?? { items: new Map(), partners: new Map(), IN: 0, OUT: 0 };
    const amt = amountOf(t);
    const it = d.items.get(t.itemCode) ?? { label: `${t.itemCode} ${t.itemName}`, unit: t.unit, INq: 0, OUTq: 0, IN: 0, OUT: 0 };
    it[t.type + "q"] += Math.abs(t.qtyM); it[t.type] += amt;
    d.items.set(t.itemCode, it);
    const pk = t.partnerId || "-";
    const p = d.partners.get(pk) ?? { label: t.partnerName || "(거래처 없음)", IN: 0, OUT: 0 };
    p[t.type] += amt;
    d.partners.set(pk, p);
    d[t.type] += amt;
    byDate.set(t.date, d);
  }
  return [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]));
}

function summaryTable(days, mode) {
  if (!days.length) return '<p class="muted">조회 기간에 입고·출고 내역이 없습니다.</p>';
  const byItem = mode === "item";
  const head = byItem
    ? '<th>일자</th><th>품목</th><th class="r">입고 수량</th><th class="r">입고 금액</th><th class="r">출고 수량</th><th class="r">출고 금액</th>'
    : '<th>일자</th><th>거래처</th><th class="r">입고 금액</th><th class="r">출고 금액</th>';
  let total = { IN: 0, OUT: 0 };
  const body = days.map(([date, d]) => {
    const list = [...(byItem ? d.items : d.partners).values()].sort((a, b) => a.label.localeCompare(b.label, "ko"));
    total.IN += d.IN; total.OUT += d.OUT;
    const rows = list.map((r, i) => `<tr>${i === 0 ? `<td rowspan="${list.length + 1}" class="nowrap"><b>${esc(date)}</b></td>` : ""}
      <td>${esc(r.label)}</td>
      ${byItem ? `<td class="r">${r.INq ? `${fmtQ(r.INq)} ${esc(r.unit)}` : ""}</td><td class="r">${r.IN ? fmtW(r.IN) : ""}</td>
        <td class="r">${r.OUTq ? `${fmtQ(r.OUTq)} ${esc(r.unit)}` : ""}</td><td class="r">${r.OUT ? fmtW(r.OUT) : ""}</td>`
        : `<td class="r">${r.IN ? fmtW(r.IN) : ""}</td><td class="r">${r.OUT ? fmtW(r.OUT) : ""}</td>`}</tr>`).join("");
    const sub = `<tr class="sep subtotal"><td><b>일계</b></td>${byItem
      ? `<td></td><td class="r"><b>${fmtW(d.IN)}</b></td><td></td><td class="r"><b>${fmtW(d.OUT)}</b></td>`
      : `<td class="r"><b>${fmtW(d.IN)}</b></td><td class="r"><b>${fmtW(d.OUT)}</b></td>`}</tr>`;
    return rows + sub;
  }).join("");
  const foot = `<tr class="grand"><td colspan="2"><b>기간 합계</b></td>${byItem
    ? `<td></td><td class="r"><b>${fmtW(total.IN)}</b></td><td></td><td class="r"><b>${fmtW(total.OUT)}</b></td>`
    : `<td class="r"><b>${fmtW(total.IN)}</b></td><td class="r"><b>${fmtW(total.OUT)}</b></td>`}</tr>`;
  return `<table class="summary"><thead><tr>${head}</tr></thead><tbody>${body}${foot}</tbody></table>`;
}

function bindCancel(root, after) {
  $$("[data-cancel]", root).forEach((b) => b.onclick = () => {
    const reason = prompt(`#${shortId(b.dataset.cancel)} 거래를 취소합니다. 사유를 입력하세요.`);
    if (!reason || !reason.trim()) return;
    guard(b, async () => { await cancelTxn(b.dataset.cancel, reason.trim()); flash("거래를 취소했습니다."); after(); });
  });
}

// ── 화면: 로그인·가입 ─────────────────────────────────────
function viewLogin(view) {
  view.innerHTML = `<div class="card narrow login">
    <h2>자재관리 시스템</h2>
    <div class="tabs"><button class="on" data-tab="login">로그인</button><button data-tab="signup">사용 신청</button></div>
    <form id="f-login">
      <label>이메일<input name="email" type="email" required autofocus></label>
      <label>비밀번호<input name="password" type="password" required></label>
      <button class="primary">로그인</button>
      <p><a href="#" id="reset">비밀번호를 잊으셨나요?</a></p>
    </form>
    <form id="f-signup" hidden>
      <p class="muted">신청하면 관리자가 승인한 뒤 사용할 수 있습니다. (맨 처음 가입하는 사람은 자동으로 관리자가 됩니다)</p>
      <label>이름<input name="name" required maxlength="50"></label>
      <label>이메일<input name="email" type="email" required></label>
      <label>비밀번호 (8자 이상)<input name="password" type="password" minlength="8" required></label>
      <button class="primary">사용 신청</button>
    </form></div>`;
  $$("[data-tab]", view).forEach((b) => b.onclick = () => {
    $$("[data-tab]", view).forEach((x) => x.classList.toggle("on", x === b));
    $("#f-login").hidden = b.dataset.tab !== "login";
    $("#f-signup").hidden = b.dataset.tab !== "signup";
  });
  $("#f-login").onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    guard(f.querySelector("button"), () => signInWithEmailAndPassword(auth, f.email.value.trim(), f.password.value));
  };
  $("#reset").onclick = (e) => {
    e.preventDefault();
    const email = $("#f-login").email.value.trim() || prompt("가입한 이메일을 입력하세요.");
    if (!email) return;
    guard(null, async () => { await sendPasswordResetEmail(auth, email); flash(`${email}(으)로 비밀번호 재설정 메일을 보냈습니다.`); });
  };
  $("#f-signup").onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    guard(f.querySelector("button"), async () => {
      if (f.password.value.length < 8) throw new AppError("비밀번호는 8자 이상이어야 합니다.");
      pendingSignupName = f.name.value.trim();
      await createUserWithEmailAndPassword(auth, f.email.value.trim(), f.password.value);
    });
  };
}
let pendingSignupName = null;

async function registerUserDoc(user, name) {
  const setup = await getDoc(doc(db, "config", "setup"));
  const batch = writeBatch(db);
  const first = !setup.exists();
  batch.set(doc(db, "users", user.uid), {
    name: name.slice(0, 50), email: user.email, role: first ? "admin" : "pending", active: true, createdAt: serverTimestamp(),
  });
  if (first) batch.set(doc(db, "config", "setup"), { adminUid: user.uid, createdAt: serverTimestamp() });
  await batch.commit();
}

function viewPending(view, reason) {
  view.innerHTML = `<div class="card narrow"><h2>${reason === "inactive" ? "사용이 중지된 계정입니다" : reason === "missing" ? "등록 정보가 없습니다" : "관리자 승인 대기 중"}</h2>
    <p>${reason === "inactive" ? "관리자에게 문의하세요." : reason === "missing" ? "아래에 이름을 입력해 사용 신청을 해 주세요." : "관리자가 승인하면 사용할 수 있습니다. 승인 후 새로 고침하세요."}</p>
    ${reason === "missing" ? '<form id="f-reg"><label>이름<input name="name" required maxlength="50"></label><button class="primary">사용 신청</button></form>' : ""}
    <p class="muted">${esc(auth.currentUser?.email)}</p>
    <button id="po">로그아웃</button> <button id="rl">새로 고침</button></div>`;
  $("#po").onclick = () => signOut(auth);
  $("#rl").onclick = () => location.reload();
  const f = $("#f-reg");
  if (f) f.onsubmit = (e) => { e.preventDefault(); guard(f.querySelector("button"), async () => { await registerUserDoc(auth.currentUser, f.name.value.trim()); location.reload(); }); };
}

// ── 화면: 재고 현황 ──────────────────────────────────────
async function viewDashboard(view, params) {
  let items = await loadItems({ activeOnly: true });
  if (!items.length && isAdmin()) {
    const all = await loadItems();
    if (!all.length) {
      const batch = writeBatch(db);
      for (const c of "ABCDE") batch.set(doc(db, "items", c), {
        code: c, name: `자재 ${c}`, spec: "", unit: "EA", unitPrice: 0, safetyM: 0, location: "", active: true, stockM: 0, lastTxnId: "",
      });
      await batch.commit();
      flash("기본 품목 A~E를 만들었습니다. [품목] 메뉴에서 품목명·단위·단가를 입력하세요.");
      items = await loadItems({ activeOnly: true });
    }
  }
  const asOf = params.get("as_of") || "";
  const stock = Object.fromEntries(items.map((i) => [i.code, i.stockM || 0]));
  if (asOf) {
    const later = await getDocs(query(collection(db, "txns"), where("date", ">", asOf)));
    later.forEach((d) => { const t = d.data(); if (t.itemCode in stock) stock[t.itemCode] -= t.qtyM; });
  }
  let total = 0, low = 0;
  const rows = items.map((it) => {
    const q = stock[it.code];
    const value = (q / 1000) * (it.unitPrice || 0);
    const isLow = q < (it.safetyM || 0);
    total += value; low += isLow;
    return { it, q, value, isLow };
  });
  const recent = (await getDocs(query(collection(db, "txns"), orderBy("createdAt", "desc"), limit(10)))).docs.map((d) => ({ id: d.id, ...d.data() }));

  view.innerHTML = `
    <div class="head-row"><h2>재고 현황${asOf ? ` <small>(${esc(asOf)} 기준)</small>` : ""}</h2>
      <form id="f-asof" class="inline"><label class="inline">기준일 <input type="date" name="as_of" value="${esc(asOf)}" max="${today()}"></label>
      <button>조회</button>${asOf ? ' <a href="#/">오늘 기준</a>' : ""}</form></div>
    <div class="stats">
      <div class="stat"><span>관리 품목</span><b>${rows.length}</b></div>
      <div class="stat"><span>총 재고금액</span><b>${fmtW(total)}원</b></div>
      <div class="stat ${low ? "warn" : ""}"><span>안전재고 미달</span><b>${low}</b></div>
    </div>
    <table><thead><tr><th>코드</th><th>품목명</th><th>규격</th><th>위치</th><th class="r">현재고</th><th>단위</th>
      <th class="r">안전재고</th><th class="r">단가</th><th class="r">재고금액</th><th>상태</th><th></th></tr></thead><tbody>
    ${rows.map(({ it, q, value, isLow }) => `<tr class="${isLow ? "low" : ""}">
      <td><b>${esc(it.code)}</b></td><td>${esc(it.name)}</td><td>${esc(it.spec)}</td><td>${esc(it.location)}</td>
      <td class="r big">${fmtQ(q)}</td><td>${esc(it.unit)}</td><td class="r">${fmtQ(it.safetyM)}</td>
      <td class="r">${fmtW(it.unitPrice)}</td><td class="r">${fmtW(value)}</td>
      <td>${isLow ? '<span class="tag red">부족</span>' : '<span class="tag green">정상</span>'}</td>
      <td class="nowrap"><a href="#/txn/IN?item=${encodeURIComponent(it.code)}">입고</a> · <a href="#/txn/OUT?item=${encodeURIComponent(it.code)}">출고</a> · <a href="#/history?item=${encodeURIComponent(it.code)}">내역</a></td>
    </tr>`).join("")}</tbody></table>
    <h3>최근 등록 10건</h3>${txnTable(recent)}`;
  $("#f-asof").onsubmit = (e) => {
    e.preventDefault();
    const v = e.target.as_of.value;
    location.hash = v ? `#/?as_of=${v}` : "#/";
  };
}

// ── 화면: 입고·출고·조정 ─────────────────────────────────
async function viewTxn(view, type, params) {
  if (!TYPE_LABEL[type] || type === "CANCEL") type = "IN";
  if (type === "ADJ" && !isAdmin()) { view.innerHTML = '<div class="card narrow"><p>재고조정은 관리자만 할 수 있습니다.</p></div>'; return; }
  const [items, partners] = await Promise.all([loadItems({ activeOnly: true }), loadPartners()]);
  const label = TYPE_LABEL[type];
  const sel = params.get("item");
  const ps = partners.filter((p) => (type === "IN" ? p.kind !== "customer" : p.kind !== "supplier"));
  view.innerHTML = `<div class="card form-card"><h2>${label} 등록</h2>
    ${type === "ADJ" ? '<p class="muted">실사로 확인한 실제 수량을 입력하면 장부 재고와의 차이만큼 조정 기록이 남습니다.</p>' : ""}
    <form id="f-txn"><div class="grid2">
      <label>품목<select name="item" required>${items.map((it) => `<option value="${esc(it.code)}" ${sel === it.code ? "selected" : ""}>${esc(it.code)} · ${esc(it.name)}</option>`).join("")}</select></label>
      <label>일자<input type="date" name="date" value="${today()}" max="${today()}" required></label>
      <label>${type === "ADJ" ? "실사 수량" : "수량"} <span id="unit" class="muted"></span><input name="qty" inputmode="decimal" required autocomplete="off"></label>
      ${type !== "ADJ" ? `<label>단가 <span class="muted">(비우면 품목 기본단가)</span><input name="price" id="price" inputmode="decimal" autocomplete="off"></label>
      <label>거래처<select name="partner"><option value="">(선택 안 함)</option>${ps.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select>
        <a href="#/partners" class="small-link">거래처 추가</a></label>` : ""}
      <label class="span2">${type === "ADJ" ? "조정 사유 (필수)" : "비고"}<input name="memo" maxlength="250" ${type === "ADJ" ? "required" : ""}></label>
    </div><p class="stock-now">현재 장부 재고: <b id="stock"></b></p>
    <button class="primary">${label} 등록</button></form></div>`;
  const f = $("#f-txn");
  const byCode = Object.fromEntries(items.map((i) => [i.code, i]));
  const upd = () => {
    const it = byCode[f.item.value]; if (!it) return;
    $("#stock").textContent = `${fmtQ(it.stockM)} ${it.unit}`;
    $("#unit").textContent = `(${it.unit})`;
    if (f.price) f.price.placeholder = fmtW(it.unitPrice);
  };
  f.item.onchange = upd; upd();
  f.onsubmit = (e) => {
    e.preventDefault();
    guard(f.querySelector("button.primary"), async () => {
      const date = f.date.value || today();
      if (date > today()) throw new AppError("미래 날짜로는 등록할 수 없습니다.");
      const qtyM = toMilli(f.qty.value, type === "ADJ" ? "실사 수량" : "수량", { allowZero: type === "ADJ" });
      const unitPrice = f.price ? toMoney(f.price.value, "단가") : null;
      const partner = f.partner?.value ? partners.find((p) => p.id === f.partner.value) : null;
      const r = await createTxn({ type, code: f.item.value, qtyM, date, unitPrice, partner, memo: f.memo.value });
      flash(`${f.item.value} ${label} ${fmtQ(Math.abs(r.delta))} ${r.it.unit} 등록 완료 (현재 재고 ${fmtQ(r.after)})`);
      byCode[f.item.value].stockM = r.after;
      f.qty.value = ""; f.memo.value = ""; if (f.price) f.price.value = "";
      upd(); f.qty.focus();
    });
  };
}

// ── 화면: 입출고 내역 ────────────────────────────────────
function monthsAgo(n) {
  const [y, m] = today().split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 - n, 1));
  return d.toISOString().slice(0, 10);
}
async function viewHistory(view, params) {
  const f = {
    from: params.get("from") || monthsAgo(2), to: params.get("to") || today(),
    item: params.get("item") || "", type: params.get("type") || "", partner: params.get("partner") || "",
    hide: params.get("hide") === "1", page: Math.max(1, Number(params.get("page")) || 1),
  };
  const [items, partners, all] = await Promise.all([loadItems(), loadPartners({ activeOnly: false }), loadTxnsByDate(f.from, f.to)]);
  const rows = all.filter((t) => (!f.item || t.itemCode === f.item) && (!f.type || t.type === f.type)
    && (!f.partner || t.partnerId === f.partner) && (!f.hide || (!t.canceled && t.type !== "CANCEL")));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const pageRows = rows.slice((f.page - 1) * PAGE, f.page * PAGE);
  const qs = (page) => "#/history?" + new URLSearchParams({ from: f.from, to: f.to, item: f.item, type: f.type, partner: f.partner, hide: f.hide ? "1" : "", page }).toString();
  view.innerHTML = `<h2>입출고 내역</h2>
    <form id="f-h" class="filters">
      <label>시작일<input type="date" name="from" value="${esc(f.from)}"></label>
      <label>종료일<input type="date" name="to" value="${esc(f.to)}"></label>
      <label>품목<select name="item"><option value="">전체</option>${items.map((it) => `<option value="${esc(it.code)}" ${f.item === it.code ? "selected" : ""}>${esc(it.code)} ${esc(it.name)}</option>`).join("")}</select></label>
      <label>구분<select name="type"><option value="">전체</option>${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${f.type === k ? "selected" : ""}>${v}</option>`).join("")}</select></label>
      <label>거래처<select name="partner"><option value="">전체</option>${partners.map((p) => `<option value="${p.id}" ${f.partner === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
      <label class="check"><input type="checkbox" name="hide" value="1" ${f.hide ? "checked" : ""}> 취소 건 숨김</label>
      <button class="primary">조회</button> <button type="button" id="xls">엑셀 내려받기</button>
    </form>
    <h3>일자별 입고·출고 금액</h3>
    <div class="tabs" id="sum-tabs"><button type="button" class="on" data-mode="item">품목별</button><button type="button" data-mode="partner">거래처별</button></div>
    <p class="muted">금액 = 수량 × 단가. 취소된 거래와 재고조정은 제외합니다. 위 조회 조건이 그대로 적용됩니다.</p>
    <div id="sum">${summaryTable(dailySummary(rows), "item")}</div>
    <h3>내역</h3>
    <p class="muted">총 ${rows.length}건${isAdmin() ? " · 잘못 입력한 거래는 '취소'를 누르면 반대 거래가 기록됩니다" : ""}</p>
    <div id="tbl">${txnTable(pageRows, { showCancel: true })}</div>
    ${pages > 1 ? `<div class="pager">${f.page > 1 ? `<a href="${qs(f.page - 1)}">이전</a>` : ""}<span>${f.page} / ${pages}</span>${f.page < pages ? `<a href="${qs(f.page + 1)}">다음</a>` : ""}</div>` : ""}`;
  const form = $("#f-h");
  form.onsubmit = (e) => {
    e.preventDefault();
    const p = new URLSearchParams({ from: form.from.value, to: form.to.value, item: form.item.value, type: form.type.value, partner: form.partner.value, hide: form.hide.checked ? "1" : "" });
    location.hash = "#/history?" + p.toString();
  };
  const days = dailySummary(rows);
  $$("#sum-tabs button", view).forEach((b) => b.onclick = () => {
    $$("#sum-tabs button", view).forEach((x) => x.classList.toggle("on", x === b));
    $("#sum").innerHTML = summaryTable(days, b.dataset.mode);
  });
  bindCancel(view, () => route());
  $("#xls").onclick = (e) => guard(e.target, () => exportXlsx(rows, items, f));
}

function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.XLSX) return res();
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new AppError("엑셀 모듈을 불러오지 못했습니다."));
    document.head.appendChild(s);
  });
}
async function exportXlsx(rows, items, f) {
  await loadScript("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js");
  const X = window.XLSX;
  const h = [["번호", "일자", "구분", "품목코드", "품목명", "수량(증감)", "단위", "처리 후 재고", "단가", "금액", "거래처", "담당자", "비고", "상태"]];
  rows.forEach((t) => h.push([shortId(t.id), t.date, TYPE_LABEL[t.type], t.itemCode, t.itemName, t.qtyM / 1000, t.unit, t.stockAfterM / 1000,
    t.unitPrice, Math.abs(t.qtyM / 1000) * t.unitPrice, t.partnerName, t.userName, t.memo, t.canceled ? "취소됨" : ""]));
  const s = [["품목코드", "품목명", "규격", "단위", "현재고", "단가", "재고금액", "안전재고", "상태"]];
  items.filter((i) => i.active).forEach((i) => s.push([i.code, i.name, i.spec, i.unit, i.stockM / 1000, i.unitPrice,
    (i.stockM / 1000) * i.unitPrice, i.safetyM / 1000, i.stockM < i.safetyM ? "부족" : ""]));
  const wb = X.utils.book_new();
  const ws1 = X.utils.aoa_to_sheet(h);
  ws1["!cols"] = [8, 12, 10, 10, 16, 12, 8, 12, 12, 14, 16, 10, 40, 8].map((w) => ({ wch: w }));
  X.utils.book_append_sheet(wb, ws1, "입출고내역");
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(s), "현재고");
  X.writeFile(wb, `입출고내역_${f.from}_${f.to}.xlsx`);
}

// ── 화면: 월별 집계 ──────────────────────────────────────
async function viewMonthly(view, params) {
  const year = Number(params.get("year")) || Number(today().slice(0, 4));
  const [items, txns] = await Promise.all([loadItems(), loadTxnsByDate(`${year}-01-01`, `${year}-12-31`)]);
  const data = {};
  for (const t of txns) {
    if (t.canceled || !["IN", "OUT"].includes(t.type)) continue;
    const m = Number(t.date.slice(5, 7));
    const d = (data[t.itemCode] ??= { IN: Array(13).fill(0), OUT: Array(13).fill(0) });
    d[t.type][m] += Math.abs(t.qtyM); d[t.type][0] += Math.abs(t.qtyM);
  }
  const months = [...Array(12)].map((_, i) => i + 1);
  view.innerHTML = `<div class="head-row"><h2>${year}년 월별 입출고 집계</h2>
    <div><a href="#/monthly?year=${year - 1}">◀ ${year - 1}</a> &nbsp; <a href="#/monthly?year=${year + 1}">${year + 1} ▶</a></div></div>
    <p class="muted">취소된 거래와 재고조정은 집계에서 제외됩니다.</p>
    <div class="scroll"><table class="monthly"><thead><tr><th>품목</th><th>구분</th>${months.map((m) => `<th class="r">${m}월</th>`).join("")}<th class="r">합계</th></tr></thead><tbody>
    ${items.map((it) => ["IN", "OUT"].map((tt) => {
      const d = data[it.code];
      return `<tr class="${tt === "OUT" ? "sep" : ""}">
        ${tt === "IN" ? `<td rowspan="2"><b>${esc(it.code)}</b> ${esc(it.name)}<br><span class="muted">${esc(it.unit)}</span></td>` : ""}
        <td><span class="tag t-${tt}">${TYPE_LABEL[tt]}</span></td>
        ${months.map((m) => `<td class="r">${d && d[tt][m] ? fmtQ(d[tt][m]) : ""}</td>`).join("")}
        <td class="r"><b>${fmtQ(d ? d[tt][0] : 0)}</b></td></tr>`;
    }).join("")).join("")}</tbody></table></div>`;
}

// ── 화면: 거래처 ─────────────────────────────────────────
async function viewPartners(view) {
  const ps = (await loadPartners({ activeOnly: false })).sort((a, b) => b.active - a.active);
  const kindSel = (v) => `<select name="kind">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}" ${k === v ? "selected" : ""}>${l}</option>`).join("")}</select>`;
  view.innerHTML = `<h2>거래처</h2>
    <form id="f-pnew" class="filters">
      <label>거래처명<input name="name" required maxlength="100"></label>
      <label>구분${kindSel("both")}</label>
      <label>연락처<input name="contact" maxlength="200" placeholder="담당자·전화번호"></label>
      <button class="primary">추가</button></form>
    <table class="edit"><thead><tr><th>거래처명</th><th>구분</th><th>연락처</th><th>사용</th><th></th></tr></thead><tbody>
    ${ps.map((p) => isAdmin() ? `<tr data-pid="${p.id}"><td><input name="name" value="${esc(p.name)}" maxlength="100"></td><td>${kindSel(p.kind)}</td>
        <td><input name="contact" value="${esc(p.contact)}" maxlength="200"></td><td><input type="checkbox" name="active" ${p.active ? "checked" : ""}></td>
        <td><button class="small" data-save>저장</button></td></tr>`
      : `<tr class="${p.active ? "" : "canceled"}"><td>${esc(p.name)}</td><td>${KIND_LABEL[p.kind]}</td><td>${esc(p.contact)}</td><td>${p.active ? "사용" : "중지"}</td><td></td></tr>`).join("")}
    </tbody></table>`;
  $("#f-pnew").onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    guard(f.querySelector("button"), async () => {
      const name = f.name.value.trim();
      if (ps.some((p) => p.name === name)) throw new AppError("이미 등록된 거래처명입니다.");
      await addDoc(collection(db, "partners"), { name, kind: f.kind.value, contact: f.contact.value.trim(), active: true });
      flash(`거래처 '${name}'을(를) 추가했습니다.`); route();
    });
  };
  $$("[data-save]", view).forEach((b) => b.onclick = () => {
    const tr = b.closest("tr");
    guard(b, async () => {
      const name = $("[name=name]", tr).value.trim();
      if (!name) throw new AppError("거래처명을 입력하세요.");
      await updateDoc(doc(db, "partners", tr.dataset.pid), {
        name, kind: $("[name=kind]", tr).value, contact: $("[name=contact]", tr).value.trim(), active: $("[name=active]", tr).checked,
      });
      flash(`거래처 '${name}'을(를) 저장했습니다.`);
    });
  });
}

// ── 화면: 품목 (관리자) ───────────────────────────────────
async function viewItems(view) {
  if (!isAdmin()) { view.innerHTML = '<div class="card narrow"><p>관리자 권한이 필요합니다.</p></div>'; return; }
  const items = await loadItems();
  const row = (it) => `<tr data-code="${esc(it?.code || "")}" class="${it ? "" : "new"}">
    <td>${it ? `<b>${esc(it.code)}</b>` : '<input name="code" size="4" placeholder="F" maxlength="20">'}</td>
    <td><input name="name" value="${esc(it?.name || "")}" maxlength="100" placeholder="${it ? "" : "새 품목명"}"></td>
    <td><input name="spec" value="${esc(it?.spec || "")}" maxlength="200"></td>
    <td><input name="unit" value="${esc(it?.unit || "EA")}" size="4" maxlength="20"></td>
    <td><input name="unitPrice" value="${it ? it.unitPrice : 0}" size="8" inputmode="decimal"></td>
    <td><input name="safety" value="${it ? it.safetyM / 1000 : 0}" size="6" inputmode="decimal"></td>
    <td><input name="location" value="${esc(it?.location || "")}" maxlength="100"></td>
    <td>${it ? `<input type="checkbox" name="active" ${it.active ? "checked" : ""}>` : ""}</td>
    <td>${it ? `${fmtQ(it.stockM)}` : ""}</td>
    <td><button class="small ${it ? "" : "primary"}" data-save>${it ? "저장" : "추가"}</button></td></tr>`;
  view.innerHTML = `<h2>품목 관리</h2>
    <p class="muted">단가는 입출고 등록 시 기본값으로 쓰입니다. 안전재고보다 재고가 적으면 현황 화면에 '부족'으로 표시됩니다. 재고 수량은 여기서 고칠 수 없으며 재고조정으로만 바뀝니다.</p>
    <table class="edit"><thead><tr><th>코드</th><th>품목명</th><th>규격</th><th>단위</th><th>단가</th><th>안전재고</th><th>보관 위치</th><th>사용</th><th>현재고</th><th></th></tr></thead>
    <tbody>${items.map(row).join("")}${row(null)}</tbody></table>`;
  $$("[data-save]", view).forEach((b) => b.onclick = () => {
    const tr = b.closest("tr");
    const g = (n) => $(`[name=${n}]`, tr);
    guard(b, async () => {
      const meta = {
        name: g("name").value.trim(), spec: g("spec").value.trim(), unit: g("unit").value.trim() || "EA",
        unitPrice: toMoney(g("unitPrice").value, "단가") ?? 0, safetyM: toMilli(g("safety").value, "안전재고", { allowZero: true }),
        location: g("location").value.trim(),
      };
      if (!meta.name) throw new AppError("품목명을 입력하세요.");
      if (tr.dataset.code) {
        await updateDoc(doc(db, "items", tr.dataset.code), { ...meta, active: g("active").checked });
        flash(`품목 ${tr.dataset.code}을(를) 저장했습니다.`);
      } else {
        const code = g("code").value.trim();
        if (!/^[A-Za-z0-9_-]{1,20}$/.test(code)) throw new AppError("품목코드는 영문·숫자·-·_ 20자 이내로 입력하세요.");
        if (items.some((i) => i.code === code)) throw new AppError("이미 있는 품목코드입니다.");
        const batch = writeBatch(db);
        batch.set(doc(db, "items", code), { code, ...meta, active: true, stockM: 0, lastTxnId: "" });
        await batch.commit();
        flash(`품목 ${code}을(를) 추가했습니다.`); route();
      }
    });
  });
}

// ── 화면: 사용자 (관리자) ─────────────────────────────────
async function viewUsers(view) {
  if (!isAdmin()) { view.innerHTML = '<div class="card narrow"><p>관리자 권한이 필요합니다.</p></div>'; return; }
  const users = (await getDocs(collection(db, "users"))).docs.map((d) => ({ uid: d.id, ...d.data() }))
    .sort((a, b) => (a.role === "pending" ? -1 : 0) - (b.role === "pending" ? -1 : 0) || a.name.localeCompare(b.name, "ko"));
  view.innerHTML = `<h2>사용자 관리</h2>
    <p class="muted">새 사용자는 로그인 화면의 [사용 신청]으로 가입한 뒤, 여기서 권한을 '담당자' 또는 '관리자'로 바꾸면 사용할 수 있습니다.
    관리자: 재고조정·거래 취소·품목·사용자 관리 / 담당자: 입고·출고 등록과 조회. 비밀번호는 각자 로그인 화면의 '비밀번호를 잊으셨나요?'로 재설정합니다.</p>
    <table class="edit"><thead><tr><th>이름</th><th>이메일</th><th>권한</th><th>사용</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr data-uid="${u.uid}" class="${u.role === "pending" ? "low" : ""}"><td>${esc(u.name)}</td><td>${esc(u.email)}</td>
      ${u.uid === me.uid ? `<td>${ROLE_LABEL[u.role]} (본인)</td><td>사용</td><td></td>` : `
      <td><select name="role">${Object.entries(ROLE_LABEL).map(([k, l]) => `<option value="${k}" ${u.role === k ? "selected" : ""}>${l}</option>`).join("")}</select></td>
      <td><input type="checkbox" name="active" ${u.active ? "checked" : ""}></td>
      <td><button class="small" data-save>저장</button></td>`}</tr>`).join("")}</tbody></table>`;
  $$("[data-save]", view).forEach((b) => b.onclick = () => {
    const tr = b.closest("tr");
    guard(b, async () => {
      await updateDoc(doc(db, "users", tr.dataset.uid), { role: $("[name=role]", tr).value, active: $("[name=active]", tr).checked });
      flash("사용자 정보를 저장했습니다."); route();
    });
  });
}

function viewMe(view) {
  view.innerHTML = `<div class="card narrow"><h2>내 정보</h2>
    <p class="muted">${esc(me.email)} · ${ROLE_LABEL[me.role]}</p>
    <form id="f-me"><label>이름<input name="name" value="${esc(me.name)}" required maxlength="50"></label><button class="primary">이름 저장</button></form>
    <p><button id="pw">비밀번호 재설정 메일 받기</button></p></div>`;
  $("#f-me").onsubmit = (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    guard(e.target.querySelector("button"), async () => { await updateDoc(doc(db, "users", me.uid), { name }); me.name = name; renderTop(); flash("이름을 저장했습니다."); });
  };
  $("#pw").onclick = (e) => guard(e.target, async () => { await sendPasswordResetEmail(auth, me.email); flash(`${me.email}(으)로 재설정 메일을 보냈습니다.`); });
}

// ── 라우터 ──────────────────────────────────────────────
async function route() {
  const view = $("#view");
  if (!auth.currentUser) { renderTop(); return viewLogin(view); }
  if (!me) return;
  if (me.role === "pending" || !me.active) { renderTop(); return viewPending(view, me.active ? "pending" : "inactive"); }
  renderTop();
  const [path, qs] = (location.hash.slice(1) || "/").split("?");
  const params = new URLSearchParams(qs || "");
  view.innerHTML = '<p class="muted">불러오는 중…</p>';
  try {
    if (path === "/" || path === "") await viewDashboard(view, params);
    else if (path.startsWith("/txn/")) await viewTxn(view, path.slice(5), params);
    else if (path === "/history") await viewHistory(view, params);
    else if (path === "/monthly") await viewMonthly(view, params);
    else if (path === "/partners") await viewPartners(view);
    else if (path === "/items") await viewItems(view);
    else if (path === "/users") await viewUsers(view);
    else if (path === "/me") viewMe(view);
    else location.hash = "#/";
  } catch (e) {
    view.innerHTML = `<div class="card narrow"><h2>화면을 불러오지 못했습니다</h2><p>${esc(errMsg(e))}</p></div>`;
  }
}
window.addEventListener("hashchange", () => { markActiveMenu(); route(); });

onAuthStateChanged(auth, async (user) => {
  me = null;
  if (!user) return route();
  try {
    let snap = await getDoc(doc(db, "users", user.uid));
    if (!snap.exists() && pendingSignupName) {
      await registerUserDoc(user, pendingSignupName);
      pendingSignupName = null;
      snap = await getDoc(doc(db, "users", user.uid));
    }
    if (!snap.exists()) { renderTop(); return viewPending($("#view"), "missing"); }
    me = { uid: user.uid, ...snap.data() };
    route();
  } catch (e) {
    flash(errMsg(e), "err");
  }
});
