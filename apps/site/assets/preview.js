// The small Raven window at the top of the page. It shows three things in turn: talking,
// sharing a screen, chatting. Choosing one stops the turning. Nothing is heard, sent or stored.
const preview = document.querySelector(".preview");
const tabs = [...preview.querySelectorAll("[data-show]")];
const faces = [...preview.querySelectorAll(".talk .face")];
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const TURN_MS = 6500;
let current = 0;
let chosen = false;
let held = false;
let visible = false;
let since = 0;

function show(index) {
  current = index;
  since = performance.now();
  preview.dataset.scene = tabs[index].dataset.show;
  tabs.forEach((tab, at) => tab.setAttribute("aria-pressed", String(at === index)));
}
tabs.forEach((tab, index) => tab.addEventListener("click", () => {
  chosen = true;
  preview.classList.add("chosen");
  show(index);
}));
for (const [event, value] of [["pointerenter", true], ["pointerleave", false], ["focusin", true], ["focusout", false]]) {
  preview.addEventListener(event, () => {
    held = value;
    since = performance.now();
  });
}

// One voice at a time. The person talking is lit, as in the app.
let speaker = 0;
let until = 0;
const level = faces.map(() => 0);
function draw(now) {
  if (!chosen && !held && now - since > TURN_MS) show((current + 1) % tabs.length);
  if (now > until) {
    speaker = (speaker + 1 + Math.floor(Math.random() * (faces.length - 1))) % faces.length;
    until = now + 1600 + Math.random() * 2400;
  }
  faces.forEach((face, index) => {
    const wave = Math.abs(Math.sin(now / 170 + index) * Math.sin(now / 410 + index * 2));
    const target = index === speaker ? 0.45 + wave * 0.55 : 0;
    level[index] += (target - level[index]) * 0.09;
    face.style.setProperty("--level", level[index].toFixed(3));
  });
  if (visible) requestAnimationFrame(draw);
}
show(0);
if (still) faces[0].style.setProperty("--level", ".8");
else new IntersectionObserver(([entry]) => {
  const was = visible;
  visible = entry.isIntersecting;
  if (visible && !was) {
    since = performance.now();
    requestAnimationFrame(draw);
  }
}).observe(preview);
