/* The matches being played now and the latest finished ones, abandoned ones included */
liveNow($("live")).catch(() => {});
db.collection("games").where("status", "in", ["completed", "aborted"]).orderBy("completedAt", "desc").limit(50).get().then((snap) => {
  $("done").innerHTML = snap.docs.map((d) => {
    const g = { players: [], ...d.data() }, won = g.status === "completed";
    return `<tr><td>${won ? `<b>${esc(g.winnerName)}</b>` : '<span class="status">Abandoned</span>'}</td><td class="hide dimt">${won ? beaten(g) : g.players.map((p) => esc(p.name)).join(", ")}</td><td class="hide">${NAME[g.mode] || esc(g.mode)}</td><td class="hide">${num(g.turnNumber || 0)} turns</td><td class="dimt">${ago(g.completedAt)}</td><td><a class="watch" href="${gameUrl(d.id)}" data-watch="${esc(d.id)}">Replay ${chev}</a></td></tr>`;
  }).join("") || '<tr><td colspan="6" class="dimt">No games yet</td></tr>';
}).catch(() => { $("done").innerHTML = '<tr><td colspan="6" class="dimt">Couldn\'t load this. Reload to try again.</td></tr>'; });
