// Admin: My profile & vacation mode (create a temporary link, see all vacations,
// email a link again, turn a link off early).
const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const dialog = $("profileDialog");
const form = $("vacationForm");

async function api(url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { location.href = "/admin/login"; throw new Error("Signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { errors: data.errors });
  return data;
}

const STATE = {
  ACTIVE: ["Active", "pill-done"],
  SCHEDULED: ["Scheduled", "pill-open"],
  EXPIRED: ["Expired", "pill-muted"],
  REVOKED: ["Turned off", "pill-err"],
};
const EMAIL = { SENT: "Email sent", FAILED: "Email failed", NOT_CONFIGURED: "Email not set up", PENDING: "Sending…" };

function note(msg) {
  $("vacNote").innerHTML = msg ? `<i class="bi bi-check-circle" aria-hidden="true"></i><span>${msg}</span>` : "";
  $("vacNote").hidden = !msg;
}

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
}

let rows = [];
function render() {
  $("vacOnBadge").hidden = !rows.some((v) => v.state === "ACTIVE");
  $("vacMsg").innerHTML = rows.length ? "" : '<div class="list-msg">No vacations yet.</div>';
  $("vacRows").innerHTML = rows.map((v) => {
    const [label, cls] = STATE[v.state] ?? [v.state, ""];
    const live = v.state === "ACTIVE" || v.state === "SCHEDULED";
    return `<tr>
      <td class="text-nowrap">${esc(v.startLabel)}<div class="small text-muted-2">to ${esc(v.endLabel)}</div></td>
      <td>${esc(v.email)}<div class="small ${v.emailStatus === "SENT" ? "text-muted-2" : "text-danger"}">${esc(EMAIL[v.emailStatus] ?? v.emailStatus)}</div></td>
      <td><span class="pill ${cls}">${label}</span>${v.revokedAt ? `<div class="small text-muted-2">${esc(v.revokedAt)}</div>` : ""}</td>
      <td class="small" style="max-width:16rem;word-break:break-all">${live
        ? `<a href="${esc(v.link)}" target="_blank" rel="noopener">${esc(v.link)}</a>`
        : `<span class="text-muted-2">${esc(v.link)}</span>`}</td>
      <td class="small text-nowrap">${esc(v.createdAt)}<div class="text-muted-2">${esc(v.createdBy)}</div></td>
      <td class="text-end">${live ? `<span class="row-actions">
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-copy="${v.id}"><i class="bi bi-clipboard" aria-hidden="true"></i> Copy link</button>
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-resend="${v.id}"><i class="bi bi-envelope" aria-hidden="true"></i> Email again</button>
        <button type="button" class="btn btn-outline theme-danger btn-sm" data-revoke="${v.id}">Turn off</button>
      </span>` : ""}</td>
    </tr>`;
  }).join("");
}

async function load() {
  try {
    rows = await api("/admin/api/vacations");
    render();
  } catch (err) {
    $("vacMsg").innerHTML = `<div class="list-msg text-danger">${esc(err.message)}</div>`;
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearErrors();
  note("");
  const body = Object.fromEntries(new FormData(form));
  const errors = {};
  if (!body.email.trim()) errors.email = "Enter the email address the link is sent to.";
  if (!body.startDate) errors.startDate = "Choose the start date.";
  if (!body.endDate) errors.endDate = "Choose the end date.";
  else if (body.startDate && body.endDate < body.startDate) errors.endDate = "The end date can't be before the start date.";
  if (Object.keys(errors).length) return showErrors({ message: "Please fill in the highlighted fields.", errors });
  const btn = form.querySelector('[type="submit"]');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-sm" aria-hidden="true"></span> Sending…';
  try {
    const v = await api("/admin/api/vacations", { method: "POST", body });
    form.reset();
    await load();
    note(v.emailStatus === "SENT"
      ? `Vacation mode is set for ${esc(v.startLabel)} to ${esc(v.endLabel)}. The link was emailed to <strong>${esc(v.email)}</strong> (copy to the portal mailbox).`
      : `The link was created, but the email could not be sent (${esc(EMAIL[v.emailStatus] ?? v.emailStatus)}). Use "Copy link" or "Email again".`);
  } catch (err) {
    showErrors(err);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
});

$("vacRows").addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const id = Number(btn.dataset.copy || btn.dataset.resend || btn.dataset.revoke);
  const v = rows.find((r) => r.id === id);
  if (!v) return;
  note("");
  try {
    if (btn.dataset.copy) {
      await navigator.clipboard.writeText(v.link);
      note("Link copied.");
      return;
    }
    if (btn.dataset.resend) {
      btn.disabled = true;
      const r = await api(`/admin/api/vacations/${id}/resend`, { method: "POST" });
      note(r.emailStatus === "SENT" ? `The link was emailed again to <strong>${esc(r.email)}</strong>.` : `The email could not be sent (${esc(EMAIL[r.emailStatus] ?? r.emailStatus)}).`);
    } else if (btn.dataset.revoke) {
      if (!confirm(`Turn off the link sent to ${v.email} (${v.startLabel} to ${v.endLabel})? It stops working straight away.`)) return;
      await api(`/admin/api/vacations/${id}/revoke`, { method: "POST" });
      note("The link was turned off.");
    }
    await load();
  } catch (err) {
    note("");
    $("vacMsg").innerHTML = `<div class="flash flash-err"><i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(err.message)}</span></div>`;
    btn.disabled = false;
  }
});

dialog.addEventListener("show.bs.dialog", () => {
  clearErrors();
  note("");
  load();
});

// Show the "Vacation mode ON" badge on the page.
load();
