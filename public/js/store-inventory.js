// Manage inventory (store and admin dashboards; the admin also gets "Edit quantity"). All items with stock, register a new item, add a
// purchase record (adds stock) and open an item's issue record PDF.
const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dash = (v) => (v ? esc(v) : "—");

const dialog = $("inventoryDialog");
const state = { items: [], item: null };
const API = dialog.dataset.api || "/store/api";        // /store/api or /admin/api/inventory
const LOGIN = dialog.dataset.login || "/store/login";
const canAdjust = dialog.hasAttribute("data-can-adjust");

async function api(url, { method = "GET", body, form } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  if (res.status === 401) { location.href = LOGIN; throw new Error("Signed out"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { errors: data.errors });
  return data;
}

// The same form sent again (a retry after a timeout or a lost connection)
// carries the same requestKey, so the server records it only once. A changed
// form gets a new key; so does the next one after a success.
const newRequestKey = () => (crypto.randomUUID?.() ?? "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
  (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
let lastRequest = null; // { sig, key }
const requestKeyFor = (sig) => {
  if (lastRequest?.sig !== sig) lastRequest = { sig, key: newRequestKey() };
  return lastRequest.key;
};

/* ---------- views ---------- */

function show(view) {
  for (const el of dialog.querySelectorAll("[data-inv-view]")) el.hidden = el.dataset.invView !== view;
  dialog.querySelector(".dialog-body").scrollTop = 0;
}

function note(msg) {
  $("invNote").innerHTML = msg ? `<i class="bi bi-check-circle" aria-hidden="true"></i><span>${esc(msg)}</span>` : "";
  $("invNote").hidden = !msg;
}

dialog.addEventListener("click", (e) => {
  if (e.target.closest("[data-inv-back]")) { show("list"); renderList(); }
});

/* ---------- list ---------- */

async function loadList() {
  $("invMsg").innerHTML = '<div class="list-msg">Loading…</div>';
  $("invRows").innerHTML = "";
  try {
    state.items = await api(`${API}/items`);
    renderList();
  } catch (err) {
    $("invMsg").innerHTML = `<div class="list-msg text-danger">${esc(err.message)}</div>`;
  }
}

const selected = new Set(); // item ids ticked for keytag download
let shown = [];             // items currently listed (after search)

function renderList() {
  const q = $("invSearch").value.trim().toLowerCase();
  shown = state.items.filter((i) => !q || i.code.toLowerCase().includes(q) || i.name.toLowerCase().includes(q));
  $("invMsg").innerHTML = !state.items.length
    ? '<div class="list-msg">No items yet. Use <strong>Register new item</strong> to add the first one.</div>'
    : !shown.length ? `<div class="list-msg">No items match "${esc(q)}".</div>` : "";
  $("invRows").innerHTML = shown.map((i) => `
    <tr class="${selected.has(i.id) ? "is-selected" : ""}">
      <td class="inv-check"><input type="checkbox" class="checkbox" data-select="${i.id}" ${selected.has(i.id) ? "checked" : ""} aria-label="Select ${esc(i.code)} for keytag download"></td>
      <td class="font-monospace text-nowrap">${esc(i.code)}</td>
      <td>${esc(i.name)}${i.make ? `<div class="small text-muted-2">${esc(i.make)}</div>` : ""}</td>
      <td class="text-end text-nowrap ${Number(i.available) > 0 ? "" : "text-danger"}"><strong>${esc(i.available)}</strong> ${esc(i.unit)}</td>
      <td class="text-end">
        <span class="row-actions">
          <button type="button" class="btn btn-outline theme-primary btn-sm" data-add="${i.id}"><i class="bi bi-plus-circle" aria-hidden="true"></i> Add inventory record</button>
          <a class="btn btn-subtle theme-secondary btn-sm" href="${API}/items/${i.id}/keytag.png" download
             title="Download the barcode keytag (PNG) for ${esc(i.code)}"><i class="bi bi-upc" aria-hidden="true"></i> Keytag</a>
          <a class="btn btn-subtle theme-secondary btn-sm" href="${API}/items/${i.id}/issues.pdf" target="_blank" rel="noopener"
             title="PDF of the ARNs ${esc(i.code)} was issued to"><i class="bi bi-file-earmark-pdf" aria-hidden="true"></i> Issued ARNs</a>
          <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-edit="${i.id}">Edit</button>
          ${canAdjust ? `<button type="button" class="btn btn-subtle theme-secondary btn-sm" data-adjust="${i.id}"><i class="bi bi-pencil-square" aria-hidden="true"></i> Edit quantity</button>` : ""}
        </span>
      </td>
    </tr>`).join("");
  syncSelection();
}

// Keytag selection bar + "select all shown" box.
const KEYTAG_MAX = 400; // per download (the server refuses more)
function syncSelection() {
  const n = selected.size;
  $("keytagCount").innerHTML = n > KEYTAG_MAX
    ? `<strong>${n}</strong> items selected. At most ${KEYTAG_MAX} keytags can be downloaded at a time; please download them in batches.`
    : n
      ? `<strong>${n}</strong> item${n === 1 ? "" : "s"} selected for keytags`
      : "Select items to download their barcode keytags together.";
  $("keytagDownload").disabled = !n || n > KEYTAG_MAX;
  $("keytagClear").hidden = !n;
  $("keytagIds").value = [...selected].join(",");
  const all = $("invSelectAll");
  const ticked = shown.filter((i) => selected.has(i.id)).length;
  all.checked = shown.length > 0 && ticked === shown.length;
  all.indeterminate = ticked > 0 && ticked < shown.length;
}

$("invSearch").addEventListener("input", renderList);
$("invRows").addEventListener("change", (e) => {
  const id = Number(e.target.dataset.select);
  if (!id) return;
  if (e.target.checked) selected.add(id); else selected.delete(id);
  e.target.closest("tr").classList.toggle("is-selected", e.target.checked);
  syncSelection();
});
$("invSelectAll").addEventListener("change", (e) => {
  for (const i of shown) { if (e.target.checked) selected.add(i.id); else selected.delete(i.id); }
  renderList();
});
$("keytagClear").addEventListener("click", () => { selected.clear(); renderList(); });

$("invRows").addEventListener("click", (e) => {
  const add = Number(e.target.closest("[data-add]")?.dataset.add);
  if (add) return openPurchase(add);
  const edit = Number(e.target.closest("[data-edit]")?.dataset.edit);
  if (edit) return openItemForm(state.items.find((i) => i.id === edit));
  const adj = Number(e.target.closest("[data-adjust]")?.dataset.adjust);
  if (adj) openAdjust(state.items.find((i) => i.id === adj));
});

/* ---------- form helpers ---------- */

function clearErrors(form) {
  form.querySelector("[data-form-error]").hidden = true;
  for (const el of form.querySelectorAll(".is-invalid")) el.classList.remove("is-invalid");
  for (const fb of form.querySelectorAll(".invalid-feedback")) { fb.textContent = ""; fb.classList.remove("d-block"); }
}

function showErrors(form, err) {
  const box = form.querySelector("[data-form-error]");
  box.innerHTML = `<i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(err.message)}</span>`;
  box.hidden = false;
  let first = null;
  for (const [name, msg] of Object.entries(err.errors ?? {})) {
    const fb = form.querySelector(`.invalid-feedback[data-for="${name}"]`);
    if (fb) { fb.textContent = msg; fb.classList.add("d-block"); }
    for (const input of form.querySelectorAll(`[name="${name}"]`)) input.classList.add("is-invalid");
    first ??= form.querySelector(`[name="${name}"]`);
  }
  (first ?? box).scrollIntoView({ block: "center", behavior: "smooth" });
}

async function submitting(form, fn) {
  const btn = form.querySelector('[type="submit"]');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-sm" aria-hidden="true"></span> Saving…';
  try { await fn(); } catch (err) { showErrors(form, err); } finally { btn.disabled = false; btn.innerHTML = label; }
}

/* ---------- register new item ---------- */

// Same form for registering (code assigned automatically) and editing.
let editingItem = null;
function openItemForm(item = null) {
  editingItem = item;
  const form = $("newItemForm");
  form.reset();
  clearErrors(form);
  $("niTitle").textContent = item ? `Edit item ${item.code}` : "Register new item";
  $("niSub").textContent = item ? "The item code can't be changed." : "The item code is assigned automatically.";
  $("niSubmit").textContent = item ? "Save changes" : "Register item";
  $("niMakeReq").hidden = Boolean(item);
  if (item) {
    $("niName").value = item.name;
    $("niMake").value = item.make ?? "";
    const radio = form.querySelector(`[name="unit"][value="${CSS.escape(item.unit)}"]`);
    if (radio) radio.checked = true;
  }
  note("");
  show("new");
  setTimeout(() => $("niName").focus(), 50);
}

$("invNewBtn").addEventListener("click", () => openItemForm());

$("newItemForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  clearErrors(form);
  const data = Object.fromEntries(new FormData(form));
  const errors = {};
  if (!data.name?.trim()) errors.name = "Item description is required.";
  if (!data.unit) errors.unit = "Choose the unit of measurement.";
  if (!editingItem && !data.make?.trim()) errors.make = "Make / brand name is required.";
  if (Object.keys(errors).length) return showErrors(form, { message: "Please fill in the highlighted fields.", errors });
  submitting(form, async () => {
    const item = editingItem
      ? await api(`${API}/items/${editingItem.id}`, { method: "PUT", body: data })
      : await api(`${API}/items`, { method: "POST", body: data });
    await loadList();
    show("list");
    note(editingItem
      ? `${item.code} updated.`
      : `${item.code} registered. Use "Add inventory record" to add its stock, or "Keytag" for its barcode.`);
  });
});

/* ---------- add inventory (purchase) record ---------- */

async function openPurchase(id) {
  const form = $("purchaseForm");
  form.reset();
  clearErrors(form);
  note("");
  try {
    state.item = await api(`${API}/items/${id}`);
  } catch (err) {
    $("invMsg").innerHTML = `<div class="flash flash-err" role="alert"><i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(err.message)}</span></div>`;
    return;
  }
  renderPurchase();
  show("purchase");
  setTimeout(() => $("pHead").focus(), 50);
}

function renderPurchase() {
  const i = state.item;
  $("pItem").innerHTML = `<tr>
    <td class="font-monospace text-nowrap">${esc(i.code)}</td><td>${esc(i.name)}</td><td>${esc(i.unit)}</td>
    <td>${dash(i.make)}</td><td class="text-end text-nowrap"><strong>${esc(i.available)}</strong> ${esc(i.unit)}</td></tr>`;
  $("pQtyUnit").textContent = `(${i.unit}${i.decimalAllowed ? "" : ", whole numbers"})`;
  $("pQty").inputMode = i.decimalAllowed ? "decimal" : "numeric";
  $("pHistorySection").hidden = !i.purchases.length;
  $("pHistory").innerHTML = i.purchases.map((p) => `<tr>
    <td class="text-nowrap">${esc(p.addedAt)}<div class="small text-muted-2">${esc(p.addedBy)}</div></td>
    <td>${esc(p.purchaseHead)}</td>
    <td class="text-end text-nowrap">${esc(p.quantity)} ${esc(i.unit)}</td>
    <td class="text-end text-nowrap">${p.rate ? `₹${esc(p.rate)}` : "—"}</td>
    <td class="text-nowrap">${[
      p.poFile && `<a href="${esc(p.poFile)}" target="_blank" rel="noopener">PO / Indent</a>`,
      p.invoiceFile && `<a href="${esc(p.invoiceFile)}" target="_blank" rel="noopener">Invoice</a>`,
    ].filter(Boolean).join(" · ") || "—"}</td>
    <td>${dash(p.remarks)}</td></tr>`).join("");
}

$("purchaseForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  clearErrors(form);
  const i = state.item;
  const head = $("pHead").value.trim();
  const qty = $("pQty").value.trim();
  const rate = $("pRate").value.trim();
  const errors = {};
  if (!head) errors.purchaseHead = "Purchase head is required.";
  if (!qty) errors.quantity = "Quantity is required.";
  else if (!(i.decimalAllowed ? /^\d+(\.\d{1,3})?$/ : /^\d+$/).test(qty) || Number(qty) <= 0) {
    errors.quantity = i.decimalAllowed ? "Enter a quantity above 0 (up to 3 decimal places)." : `Enter a whole number above 0 (${i.unit}).`;
  }
  if (rate && !/^\d{1,12}(\.\d{1,2})?$/.test(rate)) errors.rate = "Enter the rate as a number, e.g. 250 or 249.50.";
  for (const f of [$("pPo"), $("pInvoice")]) {
    if (f.files[0]?.size > 10 * 1024 * 1024) errors[f.name] = "Each file must be 10 MB or smaller.";
  }
  if (Object.keys(errors).length) return showErrors(form, { message: "Please correct the highlighted fields.", errors });
  submitting(form, async () => {
    const fd = new FormData(form);
    const sig = JSON.stringify([i.id, ...[...fd].map(([k, v]) => [k, v instanceof File ? `${v.name}:${v.size}` : v])]);
    fd.append("requestKey", requestKeyFor(sig));
    const updated = await api(`${API}/items/${i.id}/purchases`, { method: "POST", form: fd });
    lastRequest = null;
    await loadList();
    show("list");
    note(`Added ${qty} ${i.unit} to ${i.code}. Now in stock: ${updated.available} ${i.unit}.`);
  });
});

/* ---------- edit quantity (admin only) ---------- */

let adjusting = null;
function openAdjust(item) {
  const form = $("adjustForm");
  if (!form || !item) return;
  adjusting = item;
  form.reset();
  clearErrors(form);
  note("");
  $("adjTitle").textContent = `Edit quantity: ${item.code}`;
  $("adjSub").textContent = `${item.name} · now in stock: ${item.available} ${item.unit}`;
  $("adjUnit").textContent = `(${item.unit}${item.decimalAllowed ? "" : ", whole numbers"})`;
  $("adjQty").value = item.available;
  $("adjQty").inputMode = item.decimalAllowed ? "decimal" : "numeric";
  show("adjust");
  setTimeout(() => $("adjQty").select(), 50);
}

$("adjustForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  clearErrors(form);
  const i = adjusting;
  const qty = $("adjQty").value.trim();
  if (!(i.decimalAllowed ? /^\d+(\.\d{1,3})?$/ : /^\d+$/).test(qty)) {
    return showErrors(form, { message: "Please correct the quantity.", errors: {
      quantity: i.decimalAllowed ? "Enter a number of 0 or more (up to 3 decimal places)." : `Enter a whole number of 0 or more (${i.unit}).`,
    } });
  }
  submitting(form, async () => {
    const out = await api(`${API}/items/${i.id}/quantity`, { method: "PUT", body: { quantity: qty, reason: $("adjReason").value } });
    await loadList();
    show("list");
    note(out.message);
  });
});

/* ---------- open ---------- */

dialog.addEventListener("show.bs.dialog", () => {
  $("invSearch").value = "";
  note("");
  show("list");
  loadList();
});
