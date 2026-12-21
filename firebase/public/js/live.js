/* The matches being played now, as a table. mode: one ladder's, or every ladder's */
async function liveNow(el, mode) {
  const ref = db.collection("games").where("status", "==", "active"), snap = await (mode ? ref.where("mode", "==", mode) : ref).get();
  const gs = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => when(b.createdAt) - when(a.createdAt));
  el.hidden = !gs.length;
  el.innerHTML = `<h2>Live now</h2><table><thead><tr class="lab"><th>Players</th>${mode ? "" : '<th class="hide">Ladder</th>'}<th class="hide">Turn</th><th class="hide">Started</th><th></th></tr></thead><tbody>${gs.map((g) =>
    `<tr><td>${(g.players || []).map((p) => `<a href="${botUrl(p.botId)}">${esc(p.name)}</a>`).join(" v ")}</td>${mode ? "" : `<td class="hide">${NAME[g.mode] || esc(g.mode)}</td>`}<td class="hide">${num(g.turnNumber || 0)}</td><td class="hide dimt">${ago(g.createdAt)}</td><td><a class="watch" href="${gameUrl(g.id)}">Watch ${chev}</a></td></tr>`).join("")}</tbody></table>`;
}
