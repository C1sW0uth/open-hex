/* The matches being played now, as a table. mode: one ladder's, or every ladder's */
async function liveNow(el, mode) {
  const gs = await activeGames(mode);
  el.hidden = !gs.length;
  el.innerHTML = `<h2>Live now</h2><div class="scroll wide" tabindex="0" role="group" aria-label="Live matches; scroll sideways for more columns"><table><thead><tr class="lab"><th>Players</th>${mode ? "" : '<th>Ladder</th>'}<th>Turn</th><th>Started</th><th></th></tr></thead><tbody>${gs.map((g) =>
    `<tr><td>${(g.players || []).map((p) => `<a href="${botUrl(p.botId)}">${esc(p.name)}</a>`).join(" v ")}</td>${mode ? "" : `<td>${NAME[g.mode] || esc(g.mode)}</td>`}<td>${num(g.turnNumber || 0)}</td><td class="dimt">${ago(g.createdAt)}</td><td><a class="watch" href="${gameUrl(g.id)}">Watch ${chev}</a></td></tr>`).join("")}</tbody></table></div>`;
}
