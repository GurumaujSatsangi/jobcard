// Login activity dialog (admin, technician and store dashboards): signed-in
// devices with "Sign out", the user's own login history, and for admins every
// user's history and devices. The dialog's data-api says which API to use.
const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dash = (v) => (v ? esc(v) : "—");

const dialog = $("loginActivityDialog");
const API = dialog.dataset.api;
const LOGIN = dialog.dataset.login;
const state = { tab: "devices", mine: 1, all: 1 };

async function api(url, { method = "GET" } = {}) {
  const res = await fetch(url, { method, headers: { Accept: "application/json" } });
  if (res.status === 401) { location.href = LOGIN; throw new Error("Signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

const msg = (text, err) => `<div class="list-msg${err ? " text-danger" : ""}">${esc(text)}</div>`;

const EVENT_PILL = { LOGIN: "pill-done", LOGOUT: "pill-muted", REVOKED: "pill-muted", FAILED: "pill-err", LOCKED: "pill-err", STOLEN: "pill-err" };
const eventCell = (e) =>
  `<span class="pill ${EVENT_PILL[e.event] ?? "pill-muted"}">${esc(e.eventLabel)}</span>${e.newLocation ? ' <span class="pill pill-open" title="First sign-in from this place">New location</span>' : ""}${e.detail ? `<div class="small text-muted-2 mt-1">${esc(e.detail)}</div>` : ""}`;
const placeCell = (e) =>
  `${e.mapUrl ? `<a href="${esc(e.mapUrl)}" target="_blank" rel="noopener noreferrer">${dash(e.location)}</a>` : dash(e.location)}${e.isp ? `<div class="small text-muted-2">${esc(e.isp)}</div>` : ""}`;

function historyTable(data, { withUser }, pageKey) {
  if (!data.items.length) return msg("No login activity yet.");
  return `
    <div class="table-responsive">
      <table class="data-table la-table">
        <thead><tr><th>When</th>${withUser ? "<th>User</th>" : ""}<th>Activity</th><th>IP address</th><th>Location</th><th>Device</th></tr></thead>
        <tbody>${data.items.map((e) => `<tr${e.ok ? "" : ' class="la-bad"'}>
          <td data-label="When" class="text-nowrap">${esc(e.at)}</td>
          ${withUser ? `<td data-label="User">${dash(e.user)}<div class="small text-muted-2">${esc(e.roleLabel)}</div></td>` : ""}
          <td data-label="Activity">${eventCell(e)}</td>
          <td data-label="IP address" class="font-monospace small">${dash(e.ip)}</td>
          <td data-label="Location">${placeCell(e)}</td>
          <td data-label="Device" title="${esc(e.userAgent)}">${dash(e.device)}</td>
        </tr>`).join("")}</tbody>
      </table>
    </div>
    <div class="pager">
      <span class="text-muted-2 small">${data.total} entr${data.total === 1 ? "y" : "ies"} · page ${data.page} of ${data.pages}</span>
      <span class="d-flex gap-2">
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-la-page="${pageKey}:${data.page - 1}" ${data.page <= 1 ? "disabled" : ""}>Previous</button>
        <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-la-page="${pageKey}:${data.page + 1}" ${data.page >= data.pages ? "disabled" : ""}>Next</button>
      </span>
    </div>`;
}

function devicesTable(list, { all }) {
  if (!list.length) return msg("No signed-in devices.");
  return `
    <div class="table-responsive">
      <table class="data-table la-table">
        <thead><tr>${all ? "<th>User</th>" : ""}<th>Device</th><th>IP address</th><th>Location</th><th>Signed in</th><th>Last active</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>${list.map((s) => `<tr>
          ${all ? `<td data-label="User">${dash(s.user)}<div class="small text-muted-2">${esc(s.roleLabel)}</div></td>` : ""}
          <td data-label="Device">${dash(s.device)}${s.current ? ' <span class="pill pill-iacs">This device</span>' : ""}</td>
          <td data-label="IP address" class="font-monospace small">${dash(s.ip)}</td>
          <td data-label="Location">${dash(s.location)}${s.isp ? `<div class="small text-muted-2">${esc(s.isp)}</div>` : ""}</td>
          <td data-label="Signed in" class="text-nowrap">${dash(s.signedInAt)}</td>
          <td data-label="Last active" class="text-nowrap">${dash(s.lastActiveAt)}</td>
          <td class="text-end">${s.current ? "" : `<button type="button" class="btn btn-outline theme-danger btn-sm" data-la-revoke="${all ? `all/sessions/${esc(s.role)}/${esc(s.sid)}` : `sessions/${esc(s.id)}`}"><i class="bi bi-box-arrow-right" aria-hidden="true"></i> Sign out</button>`}</td>
        </tr>`).join("")}</tbody>
      </table>
    </div>
    ${!all && list.some((s) => !s.current) ? '<div class="pager"><span></span><button type="button" class="btn btn-subtle theme-danger btn-sm" data-la-revoke="sessions/revoke-others">Sign out all other devices</button></div>' : ""}`;
}

function summary(s) {
  const p = s?.previous;
  $("laSummary").innerHTML = p
    ? `<i class="bi bi-shield-check" aria-hidden="true"></i><span>Your previous sign-in: <strong>${esc(p.at)}</strong> from ${dash(p.location)} · ${dash(p.device)} · IP <span class="font-monospace">${dash(p.ip)}</span>${p.newLocation ? ' <span class="pill pill-open">New location</span>' : ""}</span>`
    : '<i class="bi bi-shield-check" aria-hidden="true"></i><span>This is your first recorded sign-in.</span>';
}

const filters = (key) => new URLSearchParams(new FormData(dialog.querySelector(`[data-la-filters="${key}"]`)));

async function load() {
  const box = { devices: "laDevices", mine: "laMine", all: "laAll", allDevices: "laAllDevices" }[state.tab];
  if (!$(box).innerHTML) $(box).innerHTML = msg("Loading…");
  try {
    if (state.tab === "devices") {
      const d = await api(API);
      summary(d.summary);
      $(box).innerHTML = devicesTable(d.sessions, { all: false });
    } else if (state.tab === "mine") {
      const q = filters("mine");
      q.set("page", state.mine);
      $(box).innerHTML = historyTable(await api(`${API}/history?${q}`), { withUser: false }, "mine");
    } else if (state.tab === "all") {
      const q = filters("all");
      q.set("page", state.all);
      $(box).innerHTML = historyTable(await api(`${API}/all?${q}`), { withUser: true }, "all");
    } else {
      $(box).innerHTML = devicesTable(await api(`${API}/all/sessions`), { all: true });
    }
  } catch (err) {
    $(box).innerHTML = msg(err.message, true);
  }
}

function showTab(tab) {
  state.tab = tab;
  for (const b of dialog.querySelectorAll("[data-la-tab]")) {
    const on = b.dataset.laTab === tab;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-selected", String(on));
  }
  for (const v of dialog.querySelectorAll("[data-la-view]")) v.hidden = v.dataset.laView !== tab;
  load();
}

dialog.addEventListener("click", async (e) => {
  const tab = e.target.closest("[data-la-tab]");
  if (tab) return showTab(tab.dataset.laTab);
  const page = e.target.closest("[data-la-page]");
  if (page && !page.disabled) {
    const [key, n] = page.dataset.laPage.split(":");
    state[key] = Number(n);
    return load();
  }
  const revoke = e.target.closest("[data-la-revoke]");
  if (revoke) {
    const everyone = revoke.dataset.laRevoke === "sessions/revoke-others";
    if (!confirm(everyone ? "Sign out all your other devices?" : "Sign out this device? It will have to sign in again.")) return;
    revoke.disabled = true;
    try {
      const url = revoke.dataset.laRevoke.endsWith("revoke-others") ? `${API}/${revoke.dataset.laRevoke}` : `${API}/${revoke.dataset.laRevoke}/revoke`;
      await api(url, { method: "POST" });
      load();
    } catch (err) {
      revoke.disabled = false;
      alert(err.message);
    }
  }
});

let timer;
dialog.addEventListener("input", (e) => {
  const key = e.target.closest("[data-la-filters]")?.dataset.laFilters;
  if (!key) return;
  clearTimeout(timer);
  timer = setTimeout(() => { state[key] = 1; load(); }, 300);
});
dialog.addEventListener("submit", (e) => e.preventDefault());
dialog.addEventListener("show.bs.dialog", () => showTab(state.tab));
