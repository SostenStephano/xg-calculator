// app.js — Router + nav toggle ONLY.
// Fixtures rendering is handled by fixtures-view.js.
// Other pages (accumulator, results, accuracy, custom-leagues, custom)
// are handled by their own modules.

const PAGES = ["fixtures", "accumulator", "results", "accuracy", "custom-leagues", "custom"];

function getCurrentPage() {
  const h = (location.hash || "").replace(/^#/, "");
  return PAGES.includes(h) ? h : "fixtures";
}

function showPage(name) {
  // Force-hide all section.page elements, then show only the active one
  document.querySelectorAll("section.page").forEach(el => {
    if (el.id === `page-${name}`) {
      el.classList.remove("hidden");
      el.style.display = "block";
    } else {
      el.classList.add("hidden");
      el.style.display = "none";
    }
  });

  // Highlight active nav link
  document.querySelectorAll(".nav-links a").forEach(a => {
    a.classList.toggle("active", a.dataset.page === name);
  });

  // Close mobile menu
  const links = document.getElementById("navLinks");
  const toggle = document.getElementById("navToggle");
  if (links) links.classList.remove("open");
  if (toggle) toggle.classList.remove("open");
}

window.addEventListener("hashchange", () => showPage(getCurrentPage()));

document.addEventListener("DOMContentLoaded", () => {
  if (!location.hash) location.hash = "#fixtures";
  showPage(getCurrentPage());

  const toggle = document.getElementById("navToggle");
  if (toggle) {
    toggle.addEventListener("click", () => {
      const links = document.getElementById("navLinks");
      if (links) links.classList.toggle("open");
      toggle.classList.toggle("open");
    });
  }
});