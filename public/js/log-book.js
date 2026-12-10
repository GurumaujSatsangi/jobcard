// Log book dialog (admin dashboard): every change made by admins, the store
// and vacation links, newest first, with filters and a CSV download.
const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dash = (v) => (v ? esc(v) : "—");

const API = "/admin/api/log-book";
const dialog = $("logBookDialog");
const form = $("lbFilters");
let page = 1;
let filtersLoaded = false;

async function api(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (res.status === 401) { location.href = "/admin/login"; throw new Error("Signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

const msg = (text, err) => `<div class="list-msg${err ? " text-danger" : ""}">${esc(text)}</div>`;

const ROLE_PILL = { admin: "pill-iacs", store: "pill-done", vacation: "pill-open" };
const ACTION_PILL = (a) => (/DELETE|REJECT|RESET|OFF|DEACTIVATE/.test(a) ? "pill-err" : /EDIT|QTY|PASSCODE|YEAR/.test(a) ? "pill-open" : "pill-muted");

// Old and new values (or other facts) under "Details".
function detailsHtml(d) {
  if (!d) return "";
  if (d.changes && Object.keys(d.changes).length) {
    return `<details class="lb-details"><summary>Old and new values</summary><table class="lb-changes">
      <thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead>
      <tbody>${Object.entries(d.changes).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${dash(v.from)}</td><td>${dash(v.to)}</td></tr>`).join("")}</tbody>
    </table></details>`;
  }
  if (d.before && d.after) {
    const list = (l) => l.map((x) => `${esc(x.name)} ${esc(x.quantity)} ${esc(x.unit)}`).join("<br>") || "—";
    return `<details class="lb-details"><summary>Before and after</summary><table class="lb-changes">
      <thead><tr><th>Before</th><th>After</th></tr></thead><tbody><tr><td>${list(d.before)}</td><td>${list(d.after)}</td></tr></tbody>
    </table></details>`;
  }
  return "";
}

function table(data) {
  if (!data.items.length) return msg("Nothing recorded for these filters.");
  return `
    <div class="table-responsive">
      <table class="data-table lb-table">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>What was done</th><th>IP / device</th></tr></thead>
        <tbody>${data.items.map((e) => `<tr>
          <td data-label="When" class="text-nowrap">${esc(e.at)}</td>
          <td data-label="Who">${dash(e.who)}<div><span class="pill ${ROLE_PILL[e.role] ?? "pill-muted"}">${esc(e.roleLabel)}</span></div></td>
          <td data-label="Action"><span class="pill ${ACTION_PILL(e.action)}">${esc(e.actionLabel)}</span>${e.target ? `<div class="small font-monospace mt-1">${esc(e.target)}</div>` : ""}</td>
          <td data-label="What was done">${esc(e.summary)}${detailsHtml(e.details)}</td>
          <td data-label="IP / device"><span class="font-monospace small">${dash(e.ip)}</span><div class="small text-muted-2">${dash(e.device)}</div></td>
        </tr>`).join("")}</tbody>
      </table>
    </div>
    <div class="pager">
      <span class="text-muted-2 small">${data.total} entr${data.total === 1 ? "y" : "ies"} · page ${data.page} of ${data.pages}</span>
      <span class="d-flex gap-2">
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-lb-page="${data.page - 1}" ${data.page <= 1 ? "disabled" : ""}>Previous</button>
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-lb-page="${data.page + 1}" ${data.page >= data.pages ? "disabled" : ""}>Next</button>
      </span>
    </div>`;
}

const params = () => {
  const p = new URLSearchParams();
  for (const [k, v] of new FormData(form)) if (v) p.set(k, v);
  return p;
};

async function loadFilters() {
  const f = await api(`${API}/filters`);
  const who = form.elements.who;
  const action = form.elements.action;
  const keepWho = who.value;
  const keepAction = action.value;
  who.innerHTML = `<option value="">Everyone</option>${f.people.map((p) => `<option value="${esc(p.value)}">${esc(p.label)}</option>`).join("")}`;
  action.innerHTML = `<option value="">All actions</option>${f.actions.map((a) => `<option value="${esc(a.value)}">${esc(a.label)}</option>`).join("")}`;
  who.value = keepWho;
  action.value = keepAction;
  filtersLoaded = true;
}

async function load() {
  const box = $("lbList");
  if (!box.innerHTML) box.innerHTML = msg("Loading…");
  const p = params();
  $("lbCsv").href = `${API}.csv?${p}`;
  p.set("page", page);
  try {
    box.innerHTML = table(await api(`${API}?${p}`));
  } catch (err) {
    box.innerHTML = msg(err.message, true);
  }
}

dialog.addEventListener("click", (e) => {
  const b = e.target.closest("[data-lb-page]");
  if (b && !b.disabled) { page = Number(b.dataset.lbPage); load(); }
});
let timer;
form.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(() => { page = 1; load(); }, 300);
});
form.addEventListener("submit", (e) => e.preventDefault());
dialog.addEventListener("show.bs.dialog", async () => {
  if (!filtersLoaded) await loadFilters().catch(() => {});
  load();
});
