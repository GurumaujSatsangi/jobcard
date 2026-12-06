// Vacation mode link.
const $ = (sel, root = document) => root.querySelector(sel);

// Code form: send as soon as all 6 digits are typed.
const codeForm = $("#vacCodeForm");
$("[data-bs-otp]", codeForm ?? document.createElement("i"))?.addEventListener("complete.bs.otpInput", () => codeForm.requestSubmit());

// Assign form: a child ticks its parent; unticking a parent unticks its children.
const assign = $("#vacAssignForm");
assign?.addEventListener("change", (e) => {
  const box = e.target;
  if (box.name !== "technicianIds") return;
  if (box.checked && box.dataset.parent) {
    const parent = $(`input[name=technicianIds][value="${box.dataset.parent}"]`, assign);
    if (parent) parent.checked = true;
  }
  if (!box.checked) assign.querySelectorAll(`input[data-parent="${box.value}"]`).forEach((c) => { c.checked = false; });
});
assign?.addEventListener("submit", (e) => {
  if (!assign.querySelector("input[name=technicianIds]:checked")) {
    e.preventDefault();
    alert("Choose at least one technician.");
  }
});

$("#vacRejectForm")?.addEventListener("submit", (e) => {
  if (!confirm("Reject this job card? The indentor will be emailed. This can't be undone.")) e.preventDefault();
});
