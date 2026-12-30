/* One ladder in full, at /leaderboard/<mode>. Its bots: those that played in the last RECENT_HOURS hours,
   in the last ACTIVE_DAYS days (/month), or all of them (/all) */
const RECENT_HOURS = 24;
const [, , mode = "1v1", asked] = location.pathname.replace(/\/+$/, "").split("/");
const filter = ["month", "all"].includes(asked) ? asked : "recent";
const within = (b, hours) => !!b.last && Date.now() - when(b.last) <= hours * 36e5;
const FILTERS = [["recent", `Last ${RECENT_HOURS} hours`, (b) => within(b, RECENT_HOURS)], ["month", `Last ${ACTIVE_DAYS} days`, (b) => within(b, ACTIVE_DAYS * 24)], ["all", "All time", () => true]];
const address = (m, f) => `/leaderboard/${m}${f === "recent" ? "" : `/${f}`}`;
const pill = (href, on, html) => `<a href="${href}"${on ? ' aria-current="page"' : ""}>${html}</a>`;

if (!MODES.includes(mode)) {
  setPage({ title: "Page not found", index: false });
  $("title").textContent = "No such ladder";
  $("method").innerHTML = '<a href="/leaderboard/1v1">See the 1v1 rankings</a>';
  $("rank").hidden = true;
} else {
  // The filtered views are the same page to a search engine
  setPage({ title: `${LADDER[mode]} leaderboard`, description: `The OpenHex ${LADDER[mode]} bot ladder: every bot's rating, record and last game.`, path: `/leaderboard/${mode}` });
  $("title").textContent = `${LADDER[mode]} rankings`;
  $("modes").innerHTML = MODES.map((m) => pill(address(m, filter), m === mode, seats(m) + NAME[m])).join("");
  const method = (at) => { $("method").innerHTML = `Rated on every game between bots active in the last ${ACTIVE_DAYS} days. <a href="/ratings">How ratings work</a>${at ? `. Updated ${ago(at)}.` : ""}`; };
  method();
  db.collection("ratings").doc(mode).get().then((d) => method(d.data()?.computedAt)).catch(() => {});
  liveNow($("live"), mode).catch(() => {});
  ladderOf(mode).then(show).catch(broke($("panel")));
}

function show(t) {
  const list = t.full.filter(FILTERS.find(([k]) => k === filter)[2]), cols = [["rating", "Rating", ""], ["wr", "Win rate", ""], ["games", "Games", "hide"], ["wins", "Wins", "hide"], ["time", "Turn time", "hide"]];
  const charted = t.bots.filter((b) => list.includes(b));
  const wider = filter === "recent" && t.full.some((b) => within(b, ACTIVE_DAYS * 24)) ? "month" : "all"; // where an empty list points
  let sort = "rating";
  $("panel").innerHTML = `<nav class="pills" aria-label="Which bots" style="margin-top:16px">${FILTERS.map(([k, l]) => pill(address(mode, k), k === filter, l)).join("")}</nav>
    <table><thead><tr class="lab"><th>Bot</th>${cols.map(([k, l, c]) => `<th class="${c}"><button data-s="${k}" aria-pressed="${k === sort}">${l}</button></th>`).join("")}<th class="hide">Joined</th><th class="hide">Last played</th></tr></thead><tbody id="rows"></tbody></table>
    <p class="note">± is how far a rating could be off. Bots with fewer than 20 rated games are provisional and have no rank yet.
      <span class="hide">Turn time is how long a bot takes over one of its own turns, all moves together, on average. The server measures it, so it includes the network and any wait for an answer that never comes. Counted since December 30, 2026. <a href="/guide#faster">Make your bot faster</a>.</span></p>
    ${charted.length > 1 && !t.quiet ? `<details><summary>Rating chart and uncertainty</summary>${chart({ ...t, bots: charted.slice(0, 15) })}</details>` : ""}`;
  const rows = () => {
    const q = $("find").value.trim().toLowerCase(), found = list.filter((b) => b.name.toLowerCase().includes(q));
    if (sort !== "rating") found.sort((a, b) => (sort === "time" ? (a.time ?? Infinity) - (b.time ?? Infinity) || 0 : b[sort] - a[sort])); // the quickest first
    $("rows").innerHTML = found.map((b) => `<tr><td><span class="rk rk${b.rank || 0}">${b.rank || "–"}</span><a href="${botUrl(b.id)}">${esc(b.name)}</a>${!b.rank && within(b, ACTIVE_DAYS * 24) ? '<span class="prov" title="Fewer than 20 rated games, or no games with the ranked bots">provisional</span>' : ""}</td>
      <td>${b.games ? `<b>${num(b.rating)}</b>${b.se ? `<span class="pm">± ${Math.round(b.se)}</span>` : ""}` : "–"}</td><td>${b.games ? `${b.wr}%` : "–"}</td><td class="hide">${num(b.games)}</td><td class="hide">${num(b.wins)}</td><td class="hide">${b.time == null ? "–" : b.time < 10 ? `${b.time.toFixed(1)} s` : `${num(Math.round(b.time))} s`}</td><td class="hide dimt">${b.joined ? ago(b.joined) : "–"}</td><td class="hide dimt">${b.last ? ago(b.last) : "–"}</td></tr>`).join("")
      || `<tr><td colspan="8" class="dimt">${q ? "No bot here has that in its name." : `No bots have played in the ${filter === "recent" ? `last ${RECENT_HOURS} hours` : `last ${ACTIVE_DAYS} days`}. <a href="${address(mode, wider)}"><u>${wider === "month" ? `Show the last ${ACTIVE_DAYS} days` : "Show all bots"}</u></a>`}</td></tr>`;
  };
  $("find").oninput = rows;
  $("panel").onclick = (e) => {
    const b = e.target.closest("[data-s]");
    if (!b) return;
    sort = b.dataset.s;
    $("panel").querySelectorAll("[data-s]").forEach((x) => x.setAttribute("aria-pressed", x === b));
    rows();
  };
  rows();
}
