// Vacation mode link: send the code form as soon as all 6 digits are typed.
const form = document.getElementById("vacCodeForm");
const otp = form?.querySelector("[data-bs-otp]");
otp?.addEventListener("complete.bs.otpInput", () => form.requestSubmit());
