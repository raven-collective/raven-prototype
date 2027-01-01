// Names the live version in the links and puts this device's system first. The page works
// without it: the links in the HTML are complete.
const agent = navigator.userAgent;
const system = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1) ? "iphone"
  : /Android/.test(agent) ? "android" : /Windows/.test(agent) ? "windows" : /Macintosh/.test(agent) ? "mac" : /Linux|X11/.test(agent) ? "linux" : "";
document.getElementById(system)?.classList.add("here");

const written = document.documentElement.dataset.version;
fetch("/latest.json", { cache: "no-store" }).then((answer) => answer.json()).then(({ version }) => {
  if (!/^\d+\.\d+\.\d+$/.test(version) || version === written) return;
  for (const link of document.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href");
    if (href.includes(written)) link.href = href.replaceAll(written, version);
  }
  for (const text of document.querySelectorAll("[data-version-text]")) text.textContent = text.textContent.replaceAll(written, version);
}).catch(() => undefined);
