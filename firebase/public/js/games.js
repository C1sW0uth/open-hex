/* The matches being played now and the latest finished ones, abandoned ones included */
liveNow($("live")).catch(() => {});
db.collection("games").where("status", "in", ["completed", "aborted"]).orderBy("completedAt", "desc").limit(50).get().then((snap) => {
  $("done").innerHTML = snap.docs.map((d) => {
    const g = { players: [], ...d.data() };
    return `<tr><td>${g.status === "completed" ? `<b>${esc(g.winnerName)}</b>` : `<span class="status">${abandoned(g.winnerName)}</span>`}</td><td class="hide dimt">${beaten(g)}</td><td class="hide">${NAME[g.mode] || esc(g.mode)}</td><td class="hide">${plural(g.turnNumber || 0, "turn")}</td><td class="dimt">${ago(g.completedAt)}</td><td><a class="watch" href="${gameUrl(d.id)}" data-watch="${esc(d.id)}">Replay ${chev}</a></td></tr>`;
  }).join("") || '<tr><td colspan="6" class="dimt">No games yet</td></tr>';
}).catch(() => { $("done").innerHTML = '<tr><td colspan="6" class="dimt">Couldn\'t load this. Reload to try again.</td></tr>'; });
