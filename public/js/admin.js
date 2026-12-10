// Admin dashboard: job cards, AC database and preventive services.
// Each card opens a dialog with a list view and a detail/form view.
const DATA = JSON.parse(document.getElementById("adminData").textContent);

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dash = (v) => (v === null || v === undefined || v === "" ? "—" : esc(v));

async function api(url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.href = "/admin/login";
    throw new Error("Signed out");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { errors: data.errors || {} });
  return data;
}

// ARNs contain "/"; in URLs they are written with "-" (the server turns them back).
const arnPath = (arn) => encodeURIComponent(String(arn).trim().replaceAll("/", "-"));

const debounce = (fn, ms = 300) => {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
};

function showView(dialog, name) {
  $$("[data-view]", dialog).forEach((v) => (v.hidden = v.dataset.view !== name));
  $(".dialog-body", dialog).scrollTop = 0;
}

function setBusy(btn, busy, label = "Saving…") {
  if (busy) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-sm" aria-hidden="true"></span> ${label}`;
  } else if (btn.dataset.label) {
    btn.disabled = false;
    btn.innerHTML = btn.dataset.label;
  }
}

function showFormError(form, err) {
  const box = $("[data-form-error]", form);
  box.innerHTML = `<i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(err.message)}</span>`;
  box.hidden = false;
  $$(".is-invalid", form).forEach((el) => el.classList.remove("is-invalid"));
  $$(".invalid-feedback", form).forEach((el) => el.classList.remove("d-block"));
  for (const [name, msg] of Object.entries(err.errors || {})) {
    $$(`[name="${name}"]`, form).forEach((el) => el.classList.add("is-invalid"));
    const fb = $(`.invalid-feedback[data-for="${name}"]`, form);
    if (fb) { fb.textContent = msg; fb.classList.add("d-block"); }
  }
  box.scrollIntoView({ block: "nearest" });
}

function clearFormError(form) {
  $("[data-form-error]", form).hidden = true;
  $$(".is-invalid", form).forEach((el) => el.classList.remove("is-invalid"));
  $$(".invalid-feedback", form).forEach((el) => el.classList.remove("d-block"));
}

// A searchable, paged list inside a dialog.
function createList({ dialog, url, columns, empty, rowAction }) {
  const area = $("[data-list]", dialog);
  const filters = $("[data-filters]", dialog);
  let page = 1;
  let seq = 0;

  async function load(p = page) {
    page = p;
    const params = new URLSearchParams({ page: String(page) });
    for (const el of $$("input, select", filters)) if (el.name && el.value) params.set(el.name, el.value);
    const mine = ++seq;
    area.innerHTML = '<div class="list-msg"><span class="spinner-border spinner-sm" aria-hidden="true"></span> Loading…</div>';
    try {
      const data = await api(`${typeof url === "function" ? url() : url}?${params}`);
      if (mine !== seq) return; // a newer search started
      render(data);
    } catch (err) {
      if (mine === seq) area.innerHTML = `<div class="flash flash-err"><i class="bi bi-exclamation-circle"></i><span>${esc(err.message)}</span></div>`;
    }
  }

  function render({ items, total, pages }) {
    const cols = typeof columns === "function" ? columns() : columns;
    if (!items.length) {
      area.innerHTML = `<div class="list-msg">${esc(typeof empty === "function" ? empty() : empty)}</div>`;
      return;
    }
    area.innerHTML = `
      <div class="table-responsive">
        <table class="data-table">
          <thead><tr>${cols.map((c) => `<th scope="col">${esc(c.label)}</th>`).join("")}<th></th></tr></thead>
          <tbody>${items.map((it, i) => `<tr>${cols.map((c) => `<td data-label="${esc(c.label)}">${c.render(it)}</td>`).join("")}
            <td class="text-end">${rowAction ? rowAction.render(it, i) : ""}</td></tr>`).join("")}</tbody>
        </table>
      </div>
      <div class="pager">
        <span class="text-muted-2 small">${total} result${total === 1 ? "" : "s"} · page ${page} of ${pages}</span>
        <span class="d-flex gap-2">
          <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>Previous</button>
          <button type="button" class="btn btn-subtle theme-secondary btn-sm" data-page="${page + 1}" ${page >= pages ? "disabled" : ""}>Next</button>
        </span>
      </div>`;
    if (rowAction) {
      $$("[data-row]", area).forEach((btn) =>
        btn.addEventListener("click", () => rowAction.onClick(items[Number(btn.dataset.row)])),
      );
    }
  }

  area.addEventListener("click", (e) => {
    const b = e.target.closest("[data-page]");
    if (b && !b.disabled) load(Number(b.dataset.page));
  });
  const reload = debounce(() => load(1));
  filters.addEventListener("input", reload);
  filters.addEventListener("change", reload);
  filters.addEventListener("submit", (e) => { e.preventDefault(); load(1); });

  return { load, reload: () => load(page) };
}

// Download button for the printable job card: a link when available,
// a disabled button (with a reason on hover) until a technician is assigned.
const receiptButton = (url, size) => url
  ? `<a class="btn btn-subtle theme-secondary ${size}" href="${esc(url)}" target="_blank" rel="noopener" title="Download the job card PDF"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> Receipt</a>`
  : `<button type="button" class="btn btn-subtle theme-secondary ${size}" disabled title="Available after a technician is assigned"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> Receipt</button>`;

// "Name (Ext. 123)" for technician pickers; children are indented under their parent.
const techLabel = (t) =>
  `${t.role === "CHILD" ? "   ↳ " : ""}${esc(t.name)}${t.phone ? ` (Ext. ${esc(t.phone)})` : ""}`;

// What happened to the Telegram message sent on assignment.
const alertNote = (status, asHtml = true) => {
  const t = status === "sent" ? "Telegram alert sent."
    : status === "failed" ? "The Telegram alert could not be sent (they may have blocked the bot)."
    : "No Telegram alert: this technician hasn't linked Telegram yet.";
  return asHtml ? esc(t) : t;
};

const statusPill = (s) =>
  `<span class="pill ${/CLOSED/.test(s) ? "pill-done" : /REJECTED/.test(s) ? "pill-err" : ""}">${esc(s)}</span>`;

/* ================= Job cards ================= */
{
  const dialog = $("#jobsDialog");
  const detail = $("[data-detail]", dialog);

  const list = createList({
    dialog,
    url: "/admin/api/job-cards",
    empty: "No job cards match.",
    columns: [
      { label: "ARN", render: (j) => `<span class="font-monospace fw-semibold">${esc(j.arn)}</span>` },
      { label: "Submitted", render: (j) => dash(j.submittedOn) },
      { label: "Indentor", render: (j) => `${esc(j.indentor)}<div class="small text-muted-2">${esc(j.department)}</div>` },
      { label: "Section", render: (j) => esc(j.section) },
      { label: "CREW No.", render: (j) => dash(j.crewSerialNumber) },
      { label: "Status", render: (j) => statusPill(j.status) },
      { label: "Technician", render: (j) => dash(j.technician) },
    ],
    rowAction: {
      // "Receipt" (the printable job card) is enabled once a technician is assigned.
      render: (j, i) => `<span class="row-actions">
        ${receiptButton(j.receiptUrl, "btn-sm")}
        <button type="button" class="btn btn-outline theme-primary btn-sm" data-row="${i}">${j.technician || /CLOSED|REJECTED/.test(j.status) ? "View" : "Assign"}</button>
      </span>`,
      onClick: (j) => openJob(j.arn),
    },
  });

  async function openJob(arn) {
    showView(dialog, "detail");
    detail.innerHTML = '<div class="list-msg"><span class="spinner-border spinner-sm"></span> Loading…</div>';
    try {
      renderJob(await api(`/admin/api/job-cards/${arnPath(arn)}`));
    } catch (err) {
      detail.innerHTML = `<div class="flash flash-err"><span>${esc(err.message)}</span></div>`;
    }
  }

  function renderJob(j) {
    const rows = [
      ["Status", statusPill(j.status)],
      ["Section", esc(j.sectionLabel)],
      ["Indentor", `${esc(j.indentor)}<div class="small text-muted-2">${esc(j.email)} · Ext. ${esc(j.contact)}</div>`],
      ["School / Department / Section / Unit", esc(j.department)],
      j.itemType && ["Item type", esc(j.itemType)],
      j.crewSerialNumber && ["CREW serial no.", esc(j.crewSerialNumber)],
      j.roomNumber && ["Room / Lab no.", esc(j.roomNumber)],
      j.labInCharge && ["Faculty / Guide / Lab In-Charge", esc(j.labInCharge)],
      j.detailsCorrect === false && ["AC details", "Indentor said the AC details were <strong>not</strong> correct"],
      ["Description", esc(j.description)],
      ["Submitted", dash(j.submittedOn)],
      [j.assigned.length > 1 ? "Technicians" : "Technician", j.assigned.length
        ? `${j.assigned.map((t) => `<div>${esc(t.name)}${t.contact ? ` · ${esc(t.contact)}` : ""}</div>`).join("")}<div class="small text-muted-2">Assigned ${dash(j.assignedAt)}</div>`
        : "Not assigned yet"],
      j.materials && ["Materials issued", `${esc(j.materials)}<div class="small text-muted-2">${dash(j.materialIssuedAt)}</div>`],
      j.closedAt && ["Closed", dash(j.closedAt)],
      j.rejection && ["Rejected", `<strong>${esc(j.rejection.reason)}</strong>${j.rejection.remarks ? `<div>${esc(j.rejection.remarks)}</div>` : ""}<div class="small text-muted-2">${esc(j.rejection.by)} · ${dash(j.rejection.at)}</div>`],
      ["Files", j.files.length
        ? j.files.map((f) => `<div><a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a> <span class="small text-muted-2">${esc(f.kind)} · ${f.sizeKb} KB</span></div>`).join("")
        : "None"],
    ].filter(Boolean);

    // Checkboxes: parents with their children indented below them.
    const assignedIds = new Set(j.assigned.map((t) => t.id));
    const checks = j.technicians.map((t) => `
      <label class="choice tech-check ${t.role === "CHILD" ? "is-child" : ""}">
        <input class="checkbox" type="checkbox" name="technicianIds" value="${t.id}" ${assignedIds.has(t.id) ? "checked" : ""}
               ${t.role === "CHILD" && t.parentId ? `data-parent="${t.parentId}"` : ""}>
        <span>${esc(t.name)}${t.phone ? ` <span class="text-muted-2">(Ext. ${esc(t.phone)})</span>` : ""}${t.role === "CHILD" ? ' <span class="small text-muted-2">child</span>' : ""}</span>
      </label>`).join("");
    const hasHierarchy = j.technicians.some((t) => t.role === "CHILD" && t.parentId);
    const hasTech = j.assigned.length > 0;

    detail.innerHTML = `
      <div class="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-4">
        <h3 class="h5 mb-0 font-monospace">${esc(j.arn)}</h3>
        ${receiptButton(j.receiptUrl, "")}
      </div>
      <div class="table-responsive mb-6"><table class="kv-table"><tbody>
        ${rows.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join("")}
      </tbody></table></div>
      ${j.closed || j.rejected ? "" : `
      <form class="assign-box" data-assign novalidate>
        <div class="flash flash-err" data-form-error role="alert" hidden></div>
        <fieldset>
          <legend class="form-label">${hasTech ? "Change technicians" : "Assign technicians"} <span class="text-muted-2 fw-normal">(${esc(j.sectionLabel)}; choose one or more)</span></legend>
          ${j.technicians.length ? `
          ${hasHierarchy ? '<p class="small text-muted-2 mb-2">Choosing a child technician also chooses their parent; the job shows in the parent\'s login.</p>' : ""}
          <div class="tech-checks">${checks}</div>
          <button type="submit" class="btn btn-solid theme-primary mt-3">${hasTech ? "Save technicians" : "Assign"}</button>`
          : '<p class="text-muted-2 mb-0">No active technicians in this section yet.</p>'}
        </fieldset>
        <div class="flash flash-ok mt-3" data-ok hidden></div>
      </form>`}
      ${j.canReject ? `
      <form class="assign-box reject-box mt-5" data-reject novalidate>
        <div class="flash flash-err" data-form-error role="alert" hidden></div>
        <fieldset>
          <legend class="form-label">Reject this job card</legend>
          <div class="choice-list">
            ${j.rejectionReasons.map((r, i) => `
            <label class="choice" for="rejReason-${i}">
              <input class="radio" type="radio" name="reason" id="rejReason-${i}" value="${esc(r.value)}" required>
              <span>${esc(r.label)}</span>
            </label>`).join("")}
          </div>
          <div class="invalid-feedback" data-for="reason"></div>
          <div class="field mt-3">
            <label class="form-label" for="rejRemarks">Remarks</label>
            <textarea class="form-control" id="rejRemarks" name="remarks" rows="3" maxlength="2000" placeholder="Shown to the indentor in the email"></textarea>
            <div class="invalid-feedback" data-for="remarks"></div>
          </div>
          <p class="small text-muted-2 mb-3">The indentor gets an email with the reason and your remarks.${hasTech ? " The assigned technicians are taken off this job card." : ""}</p>
          <button type="submit" class="btn btn-outline theme-danger"><i class="bi bi-x-circle" aria-hidden="true"></i> Reject job card</button>
        </fieldset>
      </form>` : ""}`;

    const rejectForm = $("[data-reject]", detail);
    rejectForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormError(rejectForm);
      const reason = $("input[name=reason]:checked", rejectForm)?.value;
      if (!reason) return showFormError(rejectForm, { message: "Choose the reason for rejection.", errors: { reason: "Choose the reason for rejection." } });
      if (!confirm(`Reject ${j.arn}? The indentor will be emailed. This can't be undone.`)) return;
      const btn = $("button[type=submit]", rejectForm);
      setBusy(btn, true, "Rejecting…");
      try {
        const out = await api(`/admin/api/job-cards/${arnPath(j.arn)}/reject`, { method: "POST", body: { reason, remarks: $("#rejRemarks").value } });
        await openJob(j.arn);
        detail.insertAdjacentHTML("afterbegin", `<div class="flash flash-ok mb-4" role="status"><i class="bi bi-check-circle"></i><span>${esc(out.message)}</span></div>`);
        list.reload();
      } catch (err) {
        setBusy(btn, false);
        showFormError(rejectForm, err);
      }
    });

    const form = $("[data-assign]", detail);
    // Child checked -> its parent is checked too; parent unchecked -> its children too.
    form?.addEventListener("change", (e) => {
      const box = e.target;
      if (box.name !== "technicianIds") return;
      if (box.checked && box.dataset.parent) {
        const parent = $(`input[name=technicianIds][value="${box.dataset.parent}"]`, form);
        if (parent) parent.checked = true;
      }
      if (!box.checked) {
        $$(`input[data-parent="${box.value}"]`, form).forEach((c) => { c.checked = false; });
      }
    });
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormError(form);
      const btn = $("button[type=submit]", form);
      const technicianIds = $$("input[name=technicianIds]:checked", form).map((c) => Number(c.value));
      if (!technicianIds.length) return showFormError(form, { message: "Choose at least one technician." });
      setBusy(btn, true, "Saving…");
      try {
        const { telegramAlerts } = await api(`/admin/api/job-cards/${arnPath(j.arn)}/assign`, { method: "POST", body: { technicianIds } });
        await openJob(j.arn);
        const ok = $("[data-ok]", detail);
        // Telegram result per newly added technician (children without Telegram: their parent is alerted).
        const notes = (telegramAlerts ?? [])
          .filter((a) => !(a.child && a.status === "not_linked"))
          .map((a) => `${a.name}: ${alertNote(a.status, false)}`);
        if (ok) { ok.innerHTML = `<i class="bi bi-check-circle"></i><span>Technicians saved. The job shows on their (or their parent's) My Jobs page.${notes.length ? `<br>${esc(notes.join(" "))}` : ""}</span>`; ok.hidden = false; }
        list.reload();
      } catch (err) {
        setBusy(btn, false);
        showFormError(form, err);
      }
    });
  }

  $$("[data-back]", dialog).forEach((b) => b.addEventListener("click", () => showView(dialog, "list")));
  dialog.addEventListener("show.bs.dialog", () => { showView(dialog, "list"); list.load(1); });
}

/* ================= AC database ================= */
{
  const dialog = $("#acDialog");
  const form = $("#acForm");
  const fieldsBox = $("[data-fields]", form);
  let editing = null; // sr_no when editing, null when adding

  // Build the form from the shared field list, grouped into sections.
  const groups = [...new Set(DATA.acFields.map((f) => f.group))];
  fieldsBox.innerHTML = groups.map((g) => `
    <div class="form-section">
      <div class="form-section-title">${esc(g)}</div>
      <div class="row g-4">
        ${DATA.acFields.filter((f) => f.group === g).map((f) => `
          <div class="col-12 sm:col-6 lg:col-4">
            <label class="form-label" for="ac_${f.key}">${esc(f.label)}${f.required ? ' <span class="req">*</span>' : ""}</label>
            ${input(f)}
            ${f.help ? `<div class="form-text">${esc(f.help)}</div>` : ""}
            <div class="invalid-feedback" data-for="${f.key}"></div>
          </div>`).join("")}
      </div>
    </div>`).join("");

  function input(f) {
    const id = `ac_${f.key}`;
    if (f.type === "yesno" || f.type === "choice") {
      const opts = f.type === "yesno" ? [["1", "Yes"], ["0", "No"]] : f.options.map((o) => [o, o]);
      return `<select class="form-control" id="${id}" name="${f.key}"><option value="">—</option>${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("")}</select>`;
    }
    const type = f.type === "date" ? "date" : "text";
    const mode = f.type === "int" ? 'inputmode="numeric"' : f.type === "money" ? 'inputmode="decimal"' : "";
    // Auto-numbered fields are shown but never typed in.
    return `<input type="${type}" class="form-control" id="${id}" name="${f.key}" ${mode} ${f.max ? `maxlength="${f.max}"` : ""} ${f.required ? "required" : ""} ${f.auto ? "readonly tabindex=\"-1\"" : ""}>`;
  }

  // Keytags of several ACs: the selection is kept across pages and searches.
  // At most KEYTAG_MAX at a time (the server refuses more).
  const KEYTAG_MAX = 400;
  const acSelected = new Set();
  const syncKeytags = () => {
    const n = acSelected.size;
    const pages = Math.ceil(n / 4);
    $("#acKeytagCount").innerHTML = n > KEYTAG_MAX
      ? `<strong>${n}</strong> ACs selected. At most ${KEYTAG_MAX} keytags can be downloaded at a time; please download them in batches.`
      : n
        ? `<strong>${n}</strong> AC${n === 1 ? "" : "s"} selected for keytags (${pages} A4 page${pages === 1 ? "" : "s"})`
        : "Tick ACs to download their keytags together (4 per A4 page).";
    $("#acKeytagDownload").disabled = !n || n > KEYTAG_MAX;
    $("#acKeytagClear").hidden = !n;
    $("#acKeytagIds").value = [...acSelected].sort((a, b) => a - b).join(",");
  };
  $("[data-list]", dialog).addEventListener("change", (e) => {
    const sr = Number(e.target.dataset.acSelect);
    if (!sr) return;
    if (e.target.checked) acSelected.add(sr);
    else acSelected.delete(sr);
    syncKeytags();
  });
  $("#acSelectPage").addEventListener("click", () => {
    $$("[data-ac-select]", dialog).forEach((c) => { c.checked = true; acSelected.add(Number(c.dataset.acSelect)); });
    syncKeytags();
  });
  $("#acSelectAll").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const q = $("[data-filters] input[name=q]", dialog).value.trim();
      const ids = await api(`/admin/api/ac-units/ids?${new URLSearchParams(q ? { q } : {})}`);
      ids.forEach((sr) => acSelected.add(sr));
      $$("[data-ac-select]", dialog).forEach((c) => { c.checked = acSelected.has(Number(c.dataset.acSelect)); });
      syncKeytags();
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $("#acKeytagClear").addEventListener("click", () => {
    acSelected.clear();
    $$("[data-ac-select]", dialog).forEach((c) => { c.checked = false; });
    syncKeytags();
  });

  const list = createList({
    dialog,
    url: "/admin/api/ac-units",
    empty: "No ACs match.",
    columns: [
      { label: "Keytag", render: (a) => `<input type="checkbox" class="checkbox" data-ac-select="${a.sr_no}" ${acSelected.has(a.sr_no) ? "checked" : ""} aria-label="Select ${esc(a.crew_serial_number)} for keytag download">` },
      { label: "CREW No.", render: (a) => `<span class="font-monospace">${esc(a.crew_serial_number)}</span>` },
      { label: "Brand", render: (a) => dash(a.brand) },
      { label: "Type", render: (a) => dash([a.ac_type, a.capacity_tr && `${a.capacity_tr} T`].filter(Boolean).join(", ")) },
      { label: "Room", render: (a) => dash(a.room_number) },
      { label: "In-charge", render: (a) => dash(a.in_charge) },
      { label: "School", render: (a) => dash(a.school) },
      { label: "AMC", render: (a) => dash(a.amc) },
    ],
    rowAction: {
      render: (a, i) => `<span class="row-actions">
        <a class="btn btn-subtle theme-secondary btn-sm" href="/admin/api/ac-units/${a.sr_no}/keytag.pdf" target="_blank" rel="noopener"
           title="Printable keytag with QR code for ${esc(a.crew_serial_number)}"><i class="bi bi-qr-code" aria-hidden="true"></i> Keytag</a>
        <a class="btn btn-subtle theme-secondary btn-sm" href="/admin/api/ac-units/${a.sr_no}/history.pdf" target="_blank" rel="noopener"
           title="PDF of all details and the service history of ${esc(a.crew_serial_number)}"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> Export Data</a>
        <button type="button" class="btn btn-outline theme-primary btn-sm" data-row="${i}">Edit</button>
      </span>`,
      onClick: (a) => openForm(a.sr_no),
    },
  });

  async function openForm(srNo) {
    form.reset();
    clearFormError(form);
    editing = srNo ?? null;
    $("[data-delete]", form).hidden = editing === null;
    $("[data-form-title]", form).textContent = editing === null ? "Add AC" : "Edit AC";
    $("[data-form-sub]", form).textContent = editing === null ? "Fill in what you know; every field is optional." : "Loading…";
    showView(dialog, "detail");
    if (editing === null) {
      // Show the number this AC will get (the server assigns it on save).
      try {
        const next = await api("/admin/api/ac-units/next");
        form.elements.sr_no.value = next.srNo;
        $("[data-form-sub]", form).textContent = `Will be added as ${next.crewSerialNumber}. Every field is optional.`;
      } catch { /* the server still assigns it */ }
      return form.elements.brand.focus();
    }
    try {
      const ac = await api(`/admin/api/ac-units/${editing}`);
      $("[data-form-sub]", form).textContent = ac.crew_serial_number;
      for (const f of DATA.acFields) {
        const el = form.elements[f.key];
        const v = ac[f.key];
        el.value = v === null || v === undefined ? "" : String(v);
      }
    } catch (err) {
      showFormError(form, err);
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearFormError(form);
    const body = Object.fromEntries(DATA.acFields.map((f) => [f.key, form.elements[f.key].value]));
    const btn = $("[data-save]", form);
    setBusy(btn, true);
    try {
      let note;
      if (editing === null) {
        const created = await api("/admin/api/ac-units", { method: "POST", body });
        note = `Added ${created.crewSerialNumber}.`;
      } else {
        await api(`/admin/api/ac-units/${editing}`, { method: "PUT", body });
        note = `Saved ${$("[data-form-sub]", form).textContent}.`;
      }
      setBusy(btn, false);
      showView(dialog, "list");
      list.reload();
      listNote(note);
    } catch (err) {
      setBusy(btn, false);
      showFormError(form, err);
    }
  });

  $("[data-delete]", form).addEventListener("click", async (e) => {
    const crew = $("[data-form-sub]", form).textContent;
    if (!confirm(`Delete ${crew} from the AC database? This can't be undone.`)) return;
    const btn = e.currentTarget;
    setBusy(btn, true, "Deleting…");
    try {
      await api(`/admin/api/ac-units/${editing}`, { method: "DELETE" });
      setBusy(btn, false);
      showView(dialog, "list");
      list.reload();
    } catch (err) {
      setBusy(btn, false);
      showFormError(form, err);
    }
  });

  // A short success message above the list.
  function listNote(msg) {
    const note = document.createElement("div");
    note.className = "flash flash-ok";
    note.innerHTML = `<i class="bi bi-check-circle" aria-hidden="true"></i><span>${esc(msg)}</span>`;
    $("[data-list]", dialog).before(note);
    setTimeout(() => note.remove(), 6000);
  }

  /* ---- Bulk import from CSV ---- */
  const importView = $('[data-view="import"]', dialog);
  const fileInput = $("#acCsvFile");
  const previewBox = $("[data-import-preview]", importView);
  const importError = $("[data-import-error]", importView);
  let csvText = null;

  const actionPill = (a) =>
    a === "add" ? '<span class="pill pill-done">New</span>'
    : a === "update" ? '<span class="pill">Update</span>'
    : '<span class="pill pill-err">Problem</span>';

  function showImportError(msg) {
    importError.innerHTML = `<i class="bi bi-exclamation-circle" aria-hidden="true"></i><span>${esc(msg)}</span>`;
    importError.hidden = false;
  }

  function resetImport() {
    csvText = null;
    fileInput.value = "";
    previewBox.innerHTML = "";
    importError.hidden = true;
    $("[data-file-name]", importView).textContent = "Nothing is saved until you click Import.";
  }

  async function postCsv(url) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "text/csv", Accept: "application/json" }, body: csvText });
    if (res.status === 401) { location.href = "/admin/login"; throw new Error("Signed out"); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong.");
    return data;
  }

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    importError.hidden = true;
    previewBox.innerHTML = "";
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) return showImportError("That file is over 5 MB. Split it into smaller files.");
    $("[data-file-name]", importView).textContent = file.name;
    csvText = await file.text();
    previewBox.innerHTML = '<div class="list-msg"><span class="spinner-border spinner-sm"></span> Checking the file…</div>';
    try {
      renderPreview(await postCsv("/admin/api/ac-units/import/preview"));
    } catch (err) {
      previewBox.innerHTML = "";
      showImportError(err.message);
    }
  });

  function renderPreview(p) {
    const { add, update, error } = p.counts;
    const notes = [
      p.unknownColumns.length && `Ignored columns not in the template: ${p.unknownColumns.join(", ")}.`,
      p.missingColumns.length && p.missingColumns.length < 10 && `Columns not in your file (left unchanged / empty): ${p.missingColumns.join(", ")}.`,
    ].filter(Boolean);
    previewBox.innerHTML = `
      <div class="form-section">
        <div class="form-section-title">3. Preview</div>
        <p class="mb-3"><strong>${p.total}</strong> row${p.total === 1 ? "" : "s"}:
          <strong>${add}</strong> new, <strong>${update}</strong> update${update === 1 ? "" : "s"}${error ? `, <strong class="text-danger">${error}</strong> with problems` : ""}.</p>
        ${notes.map((n) => `<p class="small text-muted-2 mb-2">${esc(n)}</p>`).join("")}
        ${error ? `<div class="flash flash-err"><i class="bi bi-exclamation-circle"></i><span>Fix these in the file, then choose it again. Nothing has been imported.</span></div>
          <ul class="problem-list">${p.problems.map((x) => `<li>${esc(x)}</li>`).join("")}${p.moreProblems ? `<li>…and ${p.moreProblems} more</li>` : ""}</ul>` : ""}
        <div class="table-responsive">
          <table class="data-table">
            <thead><tr><th>Line</th><th>Action</th><th>CREW No.</th><th>Brand</th><th>Room</th><th>In-charge</th><th>School</th><th>AMC</th></tr></thead>
            <tbody>${p.sample.map((r) => `<tr>
              <td>${r.line}</td><td>${actionPill(r.action)}</td>
              <td class="font-monospace">${r.crewSerialNumber ? esc(r.crewSerialNumber) : '<span class="text-muted-2">next number</span>'}</td>
              <td>${dash(r.brand)}</td><td>${dash(r.roomNumber)}</td><td>${dash(r.inCharge)}</td><td>${dash(r.school)}</td><td>${dash(r.amc)}</td>
            </tr>`).join("")}</tbody>
          </table>
        </div>
        ${p.total > p.sample.length ? `<p class="small text-muted-2 mt-2">Showing the first ${p.sample.length} of ${p.total} rows.</p>` : ""}
      </div>
      <div class="form-actions">
        <span class="flex-grow-1"></span>
        <button type="button" class="btn btn-subtle theme-secondary" data-import-cancel>Cancel</button>
        <button type="button" class="btn btn-solid theme-primary" data-import-go ${error || !(add + update) ? "disabled" : ""}>
          Import ${add + update} AC${add + update === 1 ? "" : "s"}
        </button>
      </div>`;

    $("[data-import-cancel]", previewBox).addEventListener("click", resetImport);
    $("[data-import-go]", previewBox).addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      setBusy(btn, true, "Importing…");
      try {
        const r = await postCsv("/admin/api/ac-units/import/commit");
        resetImport();
        showView(dialog, "list");
        list.load(1);
        listNote(`Imported: ${r.added} added${r.newFrom ? ` (${r.newFrom}${r.newTo !== r.newFrom ? ` to ${r.newTo}` : ""})` : ""}, ${r.updated} updated.`);
      } catch (err) {
        setBusy(btn, false);
        showImportError(err.message);
      }
    });
  }

  $("[data-import]", dialog).addEventListener("click", () => { resetImport(); showView(dialog, "import"); });
  $("[data-add]", dialog).addEventListener("click", () => openForm(null));
  $$("[data-back]", dialog).forEach((b) => b.addEventListener("click", () => showView(dialog, "list")));
  dialog.addEventListener("show.bs.dialog", () => { showView(dialog, "list"); list.load(1); });
}

/* ================= Preventive service ================= */
{
  const dialog = $("#psDialog");
  const form = $("#psForm");
  const resetForm = $("#psResetForm");
  const typesBox = $("[data-types]", form);
  const techSelect = $("#psTechnician");
  let tab = "acs";
  let current = null; // the AC being applied for
  let resetInfo = null;

  // PS badges: grey = not raised, yellow = raised but not completed, green = completed.
  const doneChips = (a) => DATA.preventiveTypes
    .map((t) => {
      const completed = a.completed?.includes(t.value);
      const raised = a.done.includes(t.value);
      const cls = completed ? "is-done" : raised ? "is-open" : "";
      const note = completed ? " – completed" : raised ? " – raised, not completed yet" : "";
      return `<span class="chip-ps ${cls}" title="${esc(t.label)}${note}">PS${t.value}</span>`;
    })
    .join("");

  // Preventive service status: green only when completed, yellow until then.
  const psPill = (s) => `<span class="pill ${s.completed ? "pill-done" : "pill-open"}">${esc(s.status)}</span>`;

  const columns = {
    acs: [
      { label: "CREW No.", render: (a) => `<span class="font-monospace">${esc(a.crewSerialNumber)}</span>` },
      { label: "Room", render: (a) => dash(a.roomNumber) },
      { label: "In-charge", render: (a) => dash(a.inCharge) },
      { label: "School", render: (a) => dash(a.school) },
      { label: "AMC till", render: (a) => dash(a.amcEnd) },
      { label: "Raised", render: (a) => `<span class="chips">${doneChips(a)}</span>` },
    ],
    services: [
      { label: "Reference", render: (s) => `<span class="font-monospace fw-semibold">${esc(s.ref)}</span>` },
      { label: "CREW No.", render: (s) => `<span class="font-monospace">${esc(s.crewSerialNumber)}</span>` },
      { label: "Place", render: (s) => dash(s.place) },
      { label: "Type", render: (s) => esc(s.serviceType) },
      { label: "Status", render: (s) => psPill(s) },
      { label: "Technician", render: (s) => dash(s.technician) },
      { label: "Requested", render: (s) => `${dash(s.requestedOn)}<div class="small text-muted-2">${esc(s.requestedBy)}</div>` },
      { label: "Completed", render: (s) => (s.closedOn || s.receiptUrl ? `${dash(s.closedOn)}${s.receiptUrl ? `<div><a href="${esc(s.receiptUrl)}" target="_blank" rel="noopener">Signed copy</a></div>` : ""}` : "—") },
    ],
  };

  const list = createList({
    dialog,
    url: () => (tab === "acs" ? "/admin/api/preventive/acs" : "/admin/api/preventive/services"),
    empty: () => (tab === "acs" ? "No ACs under AMC match." : "No preventive service applications yet."),
    columns: () => columns[tab],
    rowAction: {
      render: (a, i) => {
        // Applications: the printable preventive service receipt.
        if (tab !== "acs") return receiptButton(a.printUrl, "btn-sm");
        const all = a.done.length >= DATA.preventiveTypes.length;
        return `<button type="button" class="btn btn-outline theme-primary btn-sm" data-row="${i}" ${all ? "disabled title=\"All four raised\"" : ""}>Apply</button>`;
      },
      onClick: (a) => openApply(a),
    },
  });

  function setTab(next) {
    tab = next;
    $$("[data-tab]", dialog).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    $("[data-filters] input", dialog).placeholder = tab === "acs"
      ? "Search CREW number, room, in-charge or school" : "Search reference or CREW number";
    // "Not raised" only makes sense for the ACs list (applications are all raised).
    const statusSel = $("[data-filters] select[name=psStatus]", dialog);
    const notRaised = statusSel && $("option[data-acs-only]", statusSel);
    if (notRaised) {
      notRaised.hidden = notRaised.disabled = tab !== "acs";
      if (tab !== "acs" && statusSel.value === "none") statusSel.value = "";
    }
    list.load(1);
  }
  $$("[data-tab]", dialog).forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

  async function openApply(ac) {
    current = ac;
    form.reset();
    clearFormError(form);
    $("[data-ac-summary]", form).innerHTML = [
      ["CREW serial no.", `<span class="font-monospace">${esc(ac.crewSerialNumber)}</span>`],
      ["Brand / capacity", dash([ac.brand, ac.capacity && `${ac.capacity} Ton`].filter(Boolean).join(", "))],
      ["Room", dash(ac.roomNumber)], ["In-charge", dash(ac.inCharge)], ["School", dash(ac.school)], ["AMC till", dash(ac.amcEnd)],
    ].map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join("");

    typesBox.innerHTML = DATA.preventiveTypes.map((t) => {
      const done = ac.done.includes(t.value);
      return `<label class="choice ${done ? "is-disabled" : ""}" for="psType${t.value}">
        <input class="radio" type="radio" name="serviceType" id="psType${t.value}" value="${t.value}" ${done ? "disabled" : ""}>
        <span>${esc(t.label)}${done ? ' <span class="small text-muted-2">(already raised)</span>' : ""}</span></label>`;
    }).join("");

    techSelect.innerHTML = '<option value="">Loading…</option>';
    showView(dialog, "apply");
    try {
      const techs = await api("/admin/api/technicians?section=AC_REFRIGERATION");
      techSelect.innerHTML = techs.length
        ? `<option value="">Choose a technician…</option>${techs.map((t) => `<option value="${t.id}">${techLabel(t)}${t.role === "CHILD" ? " (child)" : ""}</option>`).join("")}`
        : '<option value="">No active AC technicians</option>';
    } catch (err) {
      showFormError(form, err);
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearFormError(form);
    const body = {
      crewSerialNumber: current.crewSerialNumber,
      technicianId: Number(techSelect.value) || null,
      serviceType: Number(form.serviceType.value) || null,
    };
    const errors = {};
    if (!body.technicianId) errors.technicianId = "Choose a technician.";
    if (!body.serviceType) errors.serviceType = "Choose the preventive service type.";
    if (Object.keys(errors).length) return showFormError(form, { message: "Please complete the form.", errors });

    const btn = $("[data-save]", form);
    setBusy(btn, true, "Applying…");
    try {
      const { ref, telegramAlert, printUrl } = await api("/admin/api/preventive/services", { method: "POST", body });
      setBusy(btn, false);
      showView(dialog, "list");
      list.reload();
      refreshReset();
      flashList(`Preventive service ${ref} raised and sent to the technician. ${alertNote(telegramAlert, false)}`, printUrl);
    } catch (err) {
      setBusy(btn, false);
      showFormError(form, err);
    }
  });

  // printUrl: also offer the printable receipt (the note then stays until closed).
  function flashList(msg, printUrl) {
    const area = $("[data-list]", dialog);
    const note = document.createElement("div");
    note.className = "flash flash-ok";
    note.innerHTML = `<i class="bi bi-check-circle"></i><span>${esc(msg)}</span>${printUrl
      ? ` <a class="btn btn-solid theme-primary btn-sm ms-auto" href="${esc(printUrl)}" target="_blank" rel="noopener"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> Receipt</a>
         <button type="button" class="btn btn-subtle theme-secondary btn-sm" aria-label="Close">✕</button>`
      : ""}`;
    note.querySelector("button")?.addEventListener("click", () => note.remove());
    area.before(note);
    if (!printUrl) setTimeout(() => note.remove(), 6000);
  }

  // --- yearly reset ---
  async function refreshReset() {
    const btn = $("[data-reset]", dialog);
    const note = $("[data-reset-note]", dialog);
    try {
      resetInfo = await api("/admin/api/preventive/reset-status");
      btn.disabled = !resetInfo.enabled;
      btn.title = resetInfo.reason || "Download all preventive service data as CSV, then empty the register";
      note.textContent = resetInfo.lastReset
        ? `Last reset ${resetInfo.lastReset.at} by ${resetInfo.lastReset.by}`
        : resetInfo.reason || "";
    } catch {
      btn.disabled = true;
    }
  }

  $("[data-reset]", dialog).addEventListener("click", () => {
    if (!resetInfo?.enabled) return;
    resetForm.reset();
    clearFormError(resetForm);
    $("[data-save]", resetForm).disabled = true;
    $("[data-reset-summary]", resetForm).innerHTML =
      `The register has <strong>${resetInfo.total}</strong> application${resetInfo.total === 1 ? "" : "s"}` +
      (resetInfo.open ? `, of which <strong>${resetInfo.open}</strong> ${resetInfo.open === 1 ? "is" : "are"} still open and will disappear from technicians' lists.` : ".");
    showView(dialog, "reset");
    $("#psResetConfirm").focus();
  });

  $("#psResetConfirm").addEventListener("input", (e) => {
    $("[data-save]", resetForm).disabled = e.target.value.trim() !== "RESET";
  });

  resetForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearFormError(resetForm);
    const btn = $("[data-save]", resetForm);
    setBusy(btn, true, "Resetting…");
    try {
      const res = await fetch("/admin/api/preventive/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/csv, application/json" },
        body: JSON.stringify({ confirm: "RESET" }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Reset failed.");
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || "preventive-services.csv";
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setBusy(btn, false);
      showView(dialog, "list");
      list.load(1);
      refreshReset();
      flashList(`Downloaded ${name} and emptied the register.`);
    } catch (err) {
      setBusy(btn, false);
      showFormError(resetForm, err);
    }
  });

  $$("[data-back]", dialog).forEach((b) => b.addEventListener("click", () => showView(dialog, "list")));
  dialog.addEventListener("show.bs.dialog", () => { showView(dialog, "list"); setTab("acs"); refreshReset(); });
}
