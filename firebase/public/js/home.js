/* The home page: the latest matches, who leads each ladder, and the rankings */
document.addEventListener("recent", ({ detail: gs }) => {
  $("recent").innerHTML = gs.slice(0, 10).map((g) => `<tr><td><b>${esc(g.winnerName)}</b></td><td class="opp dimt">${beaten(g)}</td><td>${NAME[g.mode] || esc(g.mode)}</td><td>${Number(g.turnNumber)} turns</td><td class="dimt">${ago(g.completedAt)}</td><td><a class="watch" href="${gameUrl(g.id)}" data-watch="${esc(g.id)}">Replay ${chev}</a></td></tr>`).join("");
});
recent(24).catch(broke($("recent")));

/* Who holds the frontier: whoever leads each ladder being played now */
function holders() {
  const active = all.filter(t => !t.quiet && t.bots.length);
  $("leaders").innerHTML = active.length ? '<h2 class="lab">Ladder leaders</h2>' + active.map(t => {
    const b = t.bots[0];
    return `<a href="${botUrl(b.id)}"><span>${NAME[t.mode]}</span><b>${esc(b.name)}</b><strong>${num(b.rating)}</strong></a>`;
  }).join("") : "";
}

fetch("/api/stats").then((r) => r.json()).then((s) => { $("tally").innerHTML = `<b>${num(s.completed_games)}</b> games played by <b>${num(s.bots)}</b> bots. <b>${num(s.active_games)}</b> live now, <b>${num(s.queue)}</b> in the queue.`; }).catch(() => {});

/* The ladder */
let all = [], shown = 0, sort = "rating", every = false;
const FEW = 15;
// The top of the ladder, all of it, or every bot whose name matches. Bots without a rank come last
function rows(t) {
  const q = $("find").value.trim().toLowerCase(), top = t.bots.slice(0, FEW), lo = Math.min(...top.map((b) => b.rating)) - 60, hi = t.bots[0].rating;
  const list = q ? t.full.filter((b) => b.name.toLowerCase().includes(q)) : every ? t.full : top;
  const by = (x, y) => (sort === "rating" ? 0 : sorted(x, y, sort)) || t.full.indexOf(x) - t.full.indexOf(y);
  $("more").hidden = !!q || t.full.length <= top.length;
  $("more").innerHTML = every ? "Show the top 15" : `Show all ${t.full.length} bots ${chev}`;
  return [...list].sort(by).map((b) => {
    const r = t.quiet ? t.bots.indexOf(b) + 1 || null : b.rank;
    return `<tr><td><span class="rk rk${r || 0}">${r || "–"}</span><a href="${botUrl(b.id)}">${esc(b.name)}</a></td>${b.games ? `<td><div class="cell"><b>${num(b.rating)}</b><div class="mt"><i style="width:${Math.max(0, (b.rating - lo) / (hi - lo) * 100)}%"></i></div></div></td><td>${turnTime(b)}</td><td>${b.wr}%</td>` : '<td class="dimt">–</td>'.repeat(3)}<td>${num(b.games)}</td><td class="dimt">${b.last ? ago(b.last) : "–"}</td></tr>`;
  }).join("") || `<tr><td colspan="6" class="dimt">No ${NAME[t.mode]} bot has that in its name.</td></tr>`;
}
function ladder() {
  const t = all[shown], head = (k, l) => `<th><button data-s="${k}" aria-pressed="${sort === k}">${l}</button></th>`;
  $("tabs").innerHTML = all.map((x, i) => `<button role="tab" id="tab${i}" tabindex="${i === shown ? 0 : -1}" aria-controls="panel" aria-selected="${i === shown}" data-k="${i}">${seats(x.mode)}${NAME[x.mode]}</button>`).join("");
  $("panel").setAttribute("aria-labelledby", `tab${shown}`);
  $("panel").style.setProperty("--k", `var(${HUE[t.mode]})`);
  $("panel").innerHTML = t.bots.length ? `${t.quiet ? '<p class="note" style="margin:0 0 20px">All-time ratings · No ranked games in 30 days.</p>' : ""}
    <div class="scroll wide" tabindex="0" role="group" aria-label="The rankings; scroll sideways for more columns"><table><thead><tr class="lab"><th>Bot</th>${head("rating", "Rating")}${head("time", "Turn time")}${head("wr", "Win rate")}${head("games", "Games")}<th>Last played</th></tr></thead><tbody id="rows"></tbody></table></div><p class="note">Turn time is how long a bot takes over one of its own turns, on average, measured by the server. It includes the network.</p><div class="onward"><button class="more" id="more"></button><a class="more" href="/leaderboard/${t.mode}">Full leaderboard ${chev}</a></div><details><summary>Rating chart and uncertainty</summary>${chart({ ...t, bots: t.bots.slice(0, FEW) })}</details>` : '<p class="none">No games on this ladder yet.</p>';
  if (t.bots.length) $("rows").innerHTML = rows(t);
}
$("find").oninput = () => { if (all[shown]?.bots.length) $("rows").innerHTML = rows(all[shown]); };
$("tabs").onclick = (e) => { const b = e.target.closest("button"); if (b) { shown = Number(b.dataset.k); sort = "rating"; every = false; ladder(); $(`tab${shown}`).focus({ preventScroll: true }); } };
$("tabs").onkeydown = (e) => {
  const next = { ArrowLeft: (shown + all.length - 1) % all.length, ArrowRight: (shown + 1) % all.length, Home: 0, End: all.length - 1 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  $(`tab${next}`).click();
};
$("panel").onclick = (e) => {
  if (e.target.closest("#more")) {
    every = !every; $("rows").innerHTML = rows(all[shown]);
    if (!every) $("rank").scrollIntoView();
    return;
  }
  const b = e.target.closest("[data-s]");
  if (!b) return;
  sort = b.dataset.s;
  document.querySelectorAll("[data-s]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  $("rows").innerHTML = rows(all[shown]);
};
Promise.all(MODES.map(ladderOf)).then((r) => { all = r; ladder(); holders(); glide($("tabs"), "button", "[aria-selected=true]"); }).catch(broke($("panel")));
