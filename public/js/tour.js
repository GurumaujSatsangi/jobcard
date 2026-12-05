// Guided tour of the portal (driver.js). Starts with "Take a tour", and once
// automatically on a visitor's first visit to the home page. The home tour
// ends by opening the dashboard, where it continues with the two main actions.
import { driver } from "/vendor/driver/driver.js.mjs";

const SEEN_KEY = "jc_tour_seen";        // localStorage: don't auto-start again
const CONTINUE_KEY = "jc_tour_continue"; // sessionStorage: carry the tour to /dashboard

const store = {
  get: (s, k) => { try { return s.getItem(k); } catch { return null; } },
  set: (s, k, v) => { try { s.setItem(k, v); } catch { /* storage blocked: tour still works */ } },
  del: (s, k) => { try { s.removeItem(k); } catch { /* ignore */ } },
};

// driver.js styles, loaded only on pages with a tour.
if (!document.querySelector('link[href="/vendor/driver/driver.css"]')) {
  const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/vendor/driver/driver.css" });
  document.head.append(link);
}

const exists = (sel) => Boolean(document.querySelector(sel));
const step = (element, title, description, side = "bottom") =>
  ({ element, popover: { title, description, side, align: "center" } });

// ---------- home page ----------
function homeSteps() {
  return [
    { popover: {
      title: "Welcome to the Online Job Card Portal",
      description: "This short tour shows you how to <b>apply for a job card</b>, <b>check its status</b>, and <b>whom to call</b> in each section. Use <b>Next</b> and <b>Back</b>, or press <b>Esc</b> to close it at any time.",
    } },
    step(".hero-btn-primary", "Get started",
      "Click <b>Get started</b> to open the dashboard. That is where you <b>submit a new job card application</b> and <b>check the status</b> of one you have already submitted."),
    step(".hero-btn-secondary", "Know more",
      "Scrolls down to the live statistics, help videos and information about the Workshop and CREW."),
    step("#stats", "Realtime statistics",
      "Live numbers of job cards received, section by section. Hover over (or tap) a slice to see the exact count and percentage. They refresh every 10 minutes.", "top"),
    step('[aria-labelledby="videosTitle"]', "Help videos",
      "Short video guides on using the portal will appear here.", "top"),
    step("#about", "About us",
      "What the Workshop and CREW do, with links to read more on the IACS website.", "top"),
    step('[aria-labelledby="footContacts"]', "Section contact numbers",
      "The landline extension of every Workshop section, at the bottom of <b>every page</b>. Call the section directly for urgent work.", "top"),
    step('[aria-labelledby="footHelp"]', "Help desk",
      "Problems with the portal itself? Write to <b>onlinejobcard@iacs.res.in</b> or call <b>Extension 1703</b>.", "top"),
    step(".header-links", "Staff logins",
      "Technicians, the Store and the Admin sign in here. You do <b>not</b> need to log in to apply for a job card or check its status."),
    { element: ".hero-btn-primary", popover: {
      title: "Let's go to the dashboard",
      description: "Click <b>Open the dashboard</b> to see how to apply for a job card and check its status.",
      side: "bottom", align: "center",
      doneBtnText: "Open the dashboard →",
      onNextClick: () => {
        store.set(sessionStorage, CONTINUE_KEY, "1");
        location.href = "/dashboard";
      },
    } },
  ].filter((s) => !s.element || exists(s.element));
}

// ---------- dashboard ----------
function dashboardSteps() {
  return [
    { popover: {
      title: "The dashboard",
      description: "Everything you need is on this page: <b>apply for a new job card</b> and <b>check the status</b> of an existing one.",
    } },
    step("#tourNewJob", "1. New Job Card Application",
      "Click <b>Apply now</b> and fill in the form:<br>" +
      "• your name, official <b>@iacs.res.in</b> email, extension and department;<br>" +
      "• the <b>section</b> (AC & Refrigeration, Glass Blowing, Electrical, Mechanical or Intercom / EPABX);<br>" +
      "• for an <b>Air Conditioner</b>, its <b>CREW Serial Number</b> (or scan the QR on its keytag); for anything else, the <b>Room / Lab number</b> and <b>Faculty / Guide / Lab In-Charge</b>;<br>" +
      "• a description of the problem, and photos if you like.<br>" +
      "After you submit, you get an <b>Application Reference Number (ARN)</b>, for example <b>WS/AC/0000001</b>, and a confirmation email."),
    step("#tourStatus", "2. Check Application Status",
      "Click <b>Check status</b>, then either:<br>" +
      "• <b>By ARN</b>: type your ARN to see where your job card is (submitted, technician assigned, material issued, closed), the technician's name and contact number; or<br>" +
      "• <b>By email</b>: type the email you applied with to see all your applications.<br>" +
      "You also get an email when a technician is assigned."),
    step('[aria-labelledby="footContacts"]', "Need to talk to a section?",
      "Each section's landline extension is listed here, on every page.", "top"),
    step('[aria-labelledby="footHelp"]', "Help desk",
      "For any query about the portal: <b>onlinejobcard@iacs.res.in</b> or <b>Extension 1703</b>.", "top"),
    { popover: {
      title: "You're all set!",
      description: "Click <b>Apply now</b> to submit a job card. You can take this tour again any time with the <b>Take a tour</b> button.",
    } },
  ].filter((s) => !s.element || exists(s.element));
}

function start(steps) {
  const tour = driver({
    steps,
    showProgress: true,
    progressText: "{{current}} of {{total}}",
    nextBtnText: "Next →",
    prevBtnText: "← Back",
    doneBtnText: "Done",
    allowClose: true,
    smoothScroll: true,
    stagePadding: 6,
    stageRadius: 8,
    popoverClass: "jc-tour",
    onDestroyed: () => store.set(localStorage, SEEN_KEY, "1"),
  });
  tour.drive();
  return tour;
}

const onDashboard = exists("#tourNewJob");
const startHere = () => start(onDashboard ? dashboardSteps() : homeSteps());

document.querySelectorAll("[data-tour-start]").forEach((b) => b.addEventListener("click", startHere));

if (onDashboard && store.get(sessionStorage, CONTINUE_KEY)) {
  // Carried over from the home tour.
  store.del(sessionStorage, CONTINUE_KEY);
  setTimeout(() => start(dashboardSteps()), 400);
} else if (!onDashboard && !store.get(localStorage, SEEN_KEY) && !location.hash) {
  // First visit to the home page: start the tour once.
  setTimeout(() => start(homeSteps()), 900);
}
