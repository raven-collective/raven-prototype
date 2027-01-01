// The room at the top of the page: who is inside, lit as they talk. Nothing is heard, sent or stored.
const scene = document.querySelector(".scene");
const button = document.querySelector("#join");
const line = document.querySelector("#line");
const faces = [...document.querySelectorAll(".face")];
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
let inside = false;
let timer = 0;

const say = (text, detail) => {
  line.firstChild.textContent = text;
  line.lastChild.textContent = detail;
};
const outside = () => say("You’re outside the Kitchen", "Three friends are in. They can’t hear you.");

button.addEventListener("click", () => {
  clearTimeout(timer);
  if (inside || button.dataset.coming) {
    inside = false;
    delete button.dataset.coming;
    scene.classList.remove("inside");
    button.textContent = "Join";
    button.className = "button join";
    outside();
    return;
  }
  button.dataset.coming = "yes";
  button.textContent = "Cancel";
  button.className = "button quiet";
  const count = (left) => {
    if (left) {
      say(`Going in, in ${left}`, "They know you’re coming. Nobody can hear you yet.");
      timer = setTimeout(count, 1000, left - 1);
      return;
    }
    delete button.dataset.coming;
    inside = true;
    scene.classList.add("inside");
    button.textContent = "Leave";
    say("You’re in the Kitchen", "Just pretend: your microphone isn’t on.");
  };
  count(3);
});
outside();

// One voice at a time, with the small overlaps of people who know each other.
let speaker = 0;
let until = 0;
const level = faces.map(() => 0);
function draw(now) {
  if (now > until) {
    const people = faces.length - 1;
    speaker = (speaker + 1 + Math.floor(Math.random() * (people - 1))) % people;
    until = now + 1600 + Math.random() * 2600;
  }
  faces.forEach((face, index) => {
    const wave = Math.abs(Math.sin(now / 170 + index) * Math.sin(now / 410 + index * 2));
    const target = index === speaker ? 0.35 + wave * 0.65 : 0;
    level[index] += (target - level[index]) * 0.09;
    face.style.setProperty("--level", level[index].toFixed(3));
  });
  if (visible) requestAnimationFrame(draw);
}
let visible = false;
if (still) faces[0].style.setProperty("--level", ".7");
else new IntersectionObserver(([entry]) => {
  const was = visible;
  visible = entry.isIntersecting;
  if (visible && !was) requestAnimationFrame(draw);
}).observe(scene);
