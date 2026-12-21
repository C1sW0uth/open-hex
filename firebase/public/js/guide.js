/* The guide: copy buttons, the menu that follows your reading, and the coordinate maps */
async function copy(text, btn) {
  const was = btn.dataset.was ||= btn.textContent;
  let ok = true;
  try { await navigator.clipboard.writeText(text); } catch { ok = false; }
  btn.textContent = ok ? "Copied" : "Couldn't copy"; btn.classList.toggle("done", ok);
  clearTimeout(btn.t);
  btn.t = setTimeout(() => { btn.textContent = was; btn.classList.remove("done"); }, 1600);
}
// The page as plain text with code fenced, ready to paste into an assistant
function asText() {
  const out = [];
  const walk = (el) => {
    for (const n of el.children) {
      if (n.matches(".copy,.next,svg,.seg")) continue;
      if (n.matches("h1,h2,h3")) out.push(`${"#".repeat(n.tagName[1])} ${n.textContent.trim()}`);
      else if (n.matches(".code")) out.push(`\`\`\`\n${n.querySelector("code").textContent}\n\`\`\``);
      else if (n.matches("table")) out.push([...n.rows].map((r) => [...r.cells].map((c) => c.textContent.trim().replace(/\s+/g, " ")).join(" | ")).join("\n"));
      else if (n.matches("ol,ul")) out.push([...n.querySelectorAll("li")].map((li) => `- ${[...li.childNodes].filter((c) => !/^(OL|UL|DIV)$/.test(c.nodeName)).map((c) => c.textContent).join("").trim().replace(/\s+/g, " ")}`).join("\n"), ...[...n.querySelectorAll("table")].map((t) => [...t.rows].map((r) => [...r.cells].map((c) => c.textContent.trim().replace(/\s+/g, " ")).join(" | ")).join("\n")));
      else if (n.matches("p,.note,summary")) out.push(n.textContent.trim().replace(/\s+/g, " "));
      else walk(n);
    }
  };
  walk(document.querySelector(".doc"));
  return `${out.join("\n\n")}\n\nSource: https://openhex.io${location.pathname}\n`;
}
document.querySelector(".doc").addEventListener("click", (e) => {
  const b = e.target.closest(".copy");
  if (b) return copy(b.matches(".all") ? asText() : b.parentElement.querySelector("code").textContent, b);
  const s = e.target.closest("[data-svg]");
  if (s) {
    for (const x of s.parentElement.children) x.setAttribute("aria-pressed", x === s);
    const coord = s.dataset.m === "coord", svg = $(s.dataset.svg);
    svg.querySelectorAll(".label-coord").forEach((x) => x.setAttribute("display", coord ? "" : "none"));
    svg.querySelectorAll(".label-index").forEach((x) => x.setAttribute("display", coord ? "none" : ""));
  }
  const v = e.target.closest("#vertex-svg circle");
  if (v) { const [x, y, z] = v.nextElementSibling.textContent.split(","); navigator.clipboard.writeText(`{"x":${x},"y":${y},"z":${z}}`).then(() => { $("tip").innerHTML = "<b>Copied</b>"; }).catch(() => {}); }
});
hint("#vertex-svg circle", (c) => `<b>Corner ${c.nextElementSibling.nextElementSibling.textContent}</b><p>${c.nextElementSibling.textContent.split(",").map((v, i) => `${"xyz"[i]} ${v}`).join(", ")}. Click to copy.</p>`);

const menu = $("menu"), links = [...document.querySelectorAll(".toc a")];
menu.onclick = () => menu.setAttribute("aria-expanded", menu.getAttribute("aria-expanded") !== "true");
document.querySelector("#pages").onclick = (e) => { if (e.target.closest("a")) menu.setAttribute("aria-expanded", "false"); };
const heads = links.map((a) => $(a.hash.slice(1)));
function mark() {
  const end = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
  let at = end ? heads.length - 1 : heads.findLastIndex((h) => h.getBoundingClientRect().top < innerHeight * .3);
  if (at < 0) at = 0;
  links.forEach((a, i) => { a.classList.toggle("on", i === at); if (i === at) a.setAttribute("aria-current", "true"); else a.removeAttribute("aria-current"); });
}
let due = 0;
addEventListener("scroll", () => { due ||= requestAnimationFrame(() => { due = 0; mark(); }); }, { passive: true });
mark();
