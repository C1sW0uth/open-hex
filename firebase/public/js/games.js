/* The matches being played now and the latest finished ones, abandoned ones included */
liveNow($("live")).catch(() => {});
finishedGames(50).then((gs) => {
  $("done").innerHTML = gs.map((d) => {
    const g = { players: [], ...d };
    return `<tr><td>${g.status === "completed" ? `<b>${esc(g.winnerName)}</b>` : `<span class="status">${abandoned(g.winnerName)}</span>`}</td><td class="opp dimt">${beaten(g)}</td><td>${NAME[g.mode] || esc(g.mode)}</td><td>${plural(g.turnNumber || 0, "turn")}</td><td class="dimt">${ago(g.completedAt)}</td><td><a class="watch" href="${gameUrl(d.id)}" data-watch="${esc(d.id)}">Replay ${chev}</a></td></tr>`;
  }).join("") || '<tr><td colspan="6" class="dimt">No games yet</td></tr>';
}).catch(() => { $("done").innerHTML = '<tr><td colspan="6" class="dimt">Couldn\'t load this. Reload to try again.</td></tr>'; });
