// Memo record book (store and admin dashboards). List of all memos (newest
// memo date first) and a form to add one. Memo numbers (WS/2026-27/0001) are
// assigned by the server. The dialog says which API to use; on the admin
// dashboard a "Reset for next year" button starts the next memo year.
import { Dialog } from "/vendor/bootstrap/js/bootstrap.bundle.min.js";

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const day = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" });
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD

const dialog = $("memoDialog");
const API = dialog.dataset.api;
const LOGIN = dialog.dataset.login;
let memos = [];
let status = null; // { year, nextYear, nextNumber }

async function api(url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { location.href = LOGIN; throw new Error("Signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { errors: data.errors });
  return data;
}

function show(view) {
  for (const el of dialog.querySelectorAll("[data-memo-view]")) el.hidden = el.dataset.memoView !== view;
  dialog.querySelector(".dialog-body").scrollTop = 0;
}

function note(msg) {
  $("memoNote").innerHTML = msg ? `<i class="bi bi-check-circle" aria-hidden="true"></i><span>${esc(msg)}</span>` : "";
  $("memoNote").hidden = !msg;
}

/* ---------- list ---------- */

async function loadList() {
  $("memoMsg").innerHTML = '<div class="list-msg">Loading…</div>';
  $("memoRows").innerHTML = "";
  try {
    ({ memos, status } = await api(API));
    renderStatus();
    renderList();
  } catch (err) {
    $("memoMsg").innerHTML = `<div class="list-msg text-danger">${esc(err.message)}</div>`;
  }
}

function renderList() {
  const q = $("memoSearch").value.trim().toLowerCase();
  const list = memos.filter((m) => !q || m.description.toLowerCase().includes(q) || day(m.memoDate).toLowerCase().includes(q)
    || (m.memoNo ?? "").toLowerCase().includes(q));
  $("memoMsg").innerHTML = !memos.length
    ? '<div class="list-msg">No memos yet. Use <strong>Add memo</strong> to record the first one.</div>'
    : !list.length ? `<div class="list-msg">No memos match "${esc(q)}".</div>` : "";
  $("memoRows").innerHTML = list.map((m) => `
    <tr>
      <td class="text-nowrap font-monospace fw-semibold">${esc(m.memoNo ?? "—")}</td>
      <td class="text-nowrap">${esc(day(m.memoDate))}</td>
      <td><div class="memo-text">${esc(m.description)}</div>
        <div class="small text-muted-2 mt-1">Added by ${esc(m.addedBy)} · ${esc(m.addedAt)}</div></td>
    </tr>`).join("");
}

function renderStatus() {
  $("memoYear").textContent = status.year;
  $("memoNext").textContent = status.nextNumber;
  $("memoFormNext").textContent = status.nextNumber;
}

$("memoSearch").addEventListener("input", renderList);

/* ---------- add ---------- */

const form = $("memoForm");

function clearErrors() {
  form.querySelector("[data-form-error]").hidden = true;
  for (const el of form.querySelectorAll(".is-invalid")) el.classList.remove("is-invalid");
  for (const fb of form.querySelectorAll(".invalid-feedback")) { fb.textContent = ""; fb.classList.remove("d-block"); }
}

function showErrors(err) {
  const box = form.querySelector("[data-form-error]");
  box.innerHTML = `<i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(err.message)}</span>`;
  box.hidden = false;
  for (const [name, msg] of Object.entries(err.errors ?? {})) {
    const fb = form.querySelector(`.invalid-feedback[data-for="${name}"]`);
    if (fb) { fb.textContent = msg; fb.classList.add("d-block"); }
    form.querySelector(`[name="${name}"]`)?.classList.add("is-invalid");
  }
  form.querySelector(".is-invalid")?.focus();
}

$("memoNewBtn").addEventListener("click", () => {
  form.reset();
  clearErrors();
  $("memoDate").value = today();
  show("new");
  setTimeout(() => $("memoDesc").focus(), 50);
});

dialog.addEventListener("click", (e) => {
  if (e.target.closest("[data-memo-back]")) show("list");
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearErrors();
  const body = { memoDate: $("memoDate").value, description: $("memoDesc").value.trim() };
  const errors = {};
  if (!body.memoDate) errors.memoDate = "Memo date is required.";
  if (!body.description) errors.description = "Description is required.";
  if (Object.keys(errors).length) return showErrors({ message: "Please fill in the highlighted fields.", errors });

  const btn = form.querySelector('[type="submit"]');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-sm" aria-hidden="true"></span> Saving…';
  try {
    const memo = await api(API, { method: "POST", body });
    await loadList();
    show("list");
    note(`Memo ${memo.memoNo} dated ${day(memo.memoDate)} saved.`);
  } catch (err) {
    showErrors(err);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
});

/* ---------- admin: start the next memo year ---------- */

const resetBtn = $("memoResetBtn");
if (resetBtn) {
  const confirmEl = $("memoResetDialog");
  const confirmDialog = Dialog.getOrCreateInstance(confirmEl);
  resetBtn.addEventListener("click", () => {
    if (!status) return;
    $("memoResetFrom").textContent = status.year;
    $("memoResetTo").textContent = status.nextYear;
    $("memoResetFirst").textContent = `WS/${status.nextYear}/0001`;
    $("memoResetError").hidden = true;
    confirmDialog.show();
  });
  confirmEl.addEventListener("click", async (e) => {
    const choice = e.target.closest("[data-memo-reset]")?.dataset.memoReset;
    if (choice === "no") return confirmDialog.hide();
    if (choice !== "yes") return;
    const btn = $("memoResetConfirm");
    btn.disabled = true;
    try {
      // The year shown on screen: a second click (or another admin's reset)
      // is refused instead of moving on another year.
      status = await api(`${API}/reset`, { method: "POST", body: { fromYear: status.year } });
      renderStatus();
      confirmDialog.hide();
      note(`Memo year is now ${status.year}. The next memo will be ${status.nextNumber}.`);
    } catch (err) {
      $("memoResetError").textContent = err.message;
      $("memoResetError").hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
}

/* ---------- open ---------- */

dialog.addEventListener("show.bs.dialog", () => {
  $("memoSearch").value = "";
  note("");
  show("list");
  loadList();
});
