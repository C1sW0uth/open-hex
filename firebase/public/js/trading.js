/* Trading between bots: who deals with whom, whose offers work, what is in demand, and what each deal led to */
const THEN = { cityBuilt: "built a city", settlementBuilt: "built a settlement", devCardBought: "bought a development card", roadBuilt: "built a road" };

function tradesOf(info, events, a) {
  const T = Object.fromEntries(info.order.map((c) => [c, { offers: 0, counters: 0, wanted: 0, closed: 0, asked: 0, yes: 0, deals: 0, gave: 0, took: 0, leader: 0 }]));
  const per = () => Object.fromEntries(RES.map((r) => [r, 0])), out = { T, deals: [], asks: per(), puts: per(), counters: 0, total: 0 }, open = new Map();
  let mover = null;
  events.forEach((e, i) => {
    if (e.type === "diceRolled") mover = e.player;
    const t = open.get(e.tradeId);
    if (e.type === "tradeProposed") {
      const counter = e.counterTo != null;
      open.set(e.tradeId, { by: e.player, counter, said: {} });
      out.total++; T[e.player][counter ? "counters" : "offers"]++;
      if (counter) out.counters++;
      for (const r of RES) { if (e.requesting[r]) out.asks[r]++; if (e.offering[r]) out.puts[r]++; }
    }
    // A bot may change its answer while an offer stands: the last one counts. Counter-offers are only put to the bot on the move
    if (t && !t.counter && (e.type === "tradeAccepted" || e.type === "tradeRejected")) t.said[e.player] = e.type === "tradeAccepted";
    if (e.type === "tradeExecuted" && T[e.partner]) {
      const before = a.series[i - 1] || [], top = Math.max(...before), front = before.filter((v) => v === top).length === 1 ? info.order[before.indexOf(top)] : null;
      const pair = [[e.player, e.partner, e.offering], [e.partner, e.player, e.requesting]];
      for (const [c, other, gave] of pair) { T[c].deals++; T[c].gave += count(gave); T[other].took += count(gave); if (other === front) T[c].leader++; }
      if (t && !t.counter) T[e.player].closed++;
      // What the bot on the move did next with its new hand, before its turn ended
      let next = null;
      for (let j = i + 1; j < events.length && !next && !/turnEnded|tradeExecuted/.test(events[j].type); j++) if (events[j].player === mover && THEN[events[j].type]) next = events[j].type;
      out.deals.push({ i, e, counter: !!t?.counter, mover, next, front: [e.player, e.partner].includes(front) ? front : null });
    }
  });
  for (const t of open.values()) {
    const said = Object.entries(t.said);
    if (said.some(([, yes]) => yes)) T[t.by].wanted++;
    for (const [c, yes] of said) if (T[c]) { T[c].asked++; T[c].yes += yes; }
  }
  return out;
}

const FIRST = 8;
function trading(info, events, a) {
  const t = tradesOf(info, events, a), { T, deals } = t, order = info.order;
  if (!t.total) return "";
  const pairs = order.flatMap((x, i) => order.slice(i + 1).map((y) => {
    const ds = deals.filter(({ e }) => [x, y].includes(e.player) && [x, y].includes(e.partner)), from = (c) => sum(ds.map(({ e }) => count(e.player === c ? e.offering : e.requesting)));
    return { x, y, n: ds.length, gx: from(x), gy: from(y) };
  })).sort((p, q) => q.n - p.n), most = Math.max(1, ...pairs.flatMap((p) => [p.gx, p.gy]));
  const name = (c) => `<b>${esc(info.names[c].name)}</b>`, best = pairs[0], rest = pairs.slice(1);
  const lead = !deals.length ? "None became a deal." : `${t.counters ? `${num(t.counters)} of them counter-offers, ` : ""}became <b>${plural(deals.length, "deal")}</b>.${rest.length && best.n > rest[0].n ? ` ${name(best.x)} and ${name(best.y)} dealt with each other most.` : ""}`;
  const gap = (r) => t.asks[r] - t.puts[r], need = [...RES].sort((x, y) => gap(y) - gap(x))[0], short = gap(need) > 0 ? ` <b class="cap1">${need}</b> was the hardest to find: ${plural(t.asks[need], "offer")} asked for it and ${num(t.puts[need])} gave it away.` : "";
  const hot = Math.max(1, ...RES.flatMap((r) => [t.asks[r], t.puts[r]]));
  // best: 1 marks the most in a row, 0 marks nothing
  const row = (l, f, best = 0, show = num) => {
    const v = order.map((c) => f(T[c])), known = v.filter((x) => x != null), m = Math.max(...known), lone = known.length > 1 && known.filter((x) => x === m).length === 1;
    return known.some(Boolean) ? `<tr><th scope="row">${l}</th>${v.map((x) => `<td class="${best && lone && x === m ? "best" : ""}">${x == null ? "–" : show(x)}</td>`).join("")}</tr>` : "";
  };
  const of = (n, d) => (d ? Math.round(n / d * 100) : null), pc = (v) => `${v}%`;
  const line = ({ i, e, counter, mover, next, front }) => `<li><button data-go="${i}"><span class="tn">Turn ${a.turns[i]}</span><span>${whois(info, e.player)} gave ${cards(e.offering)} to ${whois(info, e.partner)} for ${cards(e.requesting)}</span><span class="nt">${[counter && "Counter-offer", front && `${esc(info.names[front].name)} was in front`, next && `${esc(info.names[mover].name)} then ${THEN[next]}`].filter(Boolean).join(" · ")}</span><span class="go">Watch ${chev}</span></button></li>`;
  return `<section class="st" id="trading"><h2>Trading</h2><p class="dimt"><b>${plural(t.total, "offer")}</b>${deals.length ? (t.counters ? ", " : " ") : ". "}${lead}${short}</p>
    <div class="duo"><div><h3>Who dealt with whom</h3><div class="pairs">${pairs.map((p) => `<div class="${p.n ? "" : "none-t"}" role="img" aria-label="${esc(info.names[p.x].name)} and ${esc(info.names[p.y].name)}: ${plural(p.n, "deal")}, ${plural(p.gx, "card")} given and ${p.gy} given back"><p>${whois(info, p.x)}<span>${p.n ? plural(p.n, "deal") : "No deals"}</span>${whois(info, p.y)}</p><div class="pb"><span><b>${p.gx || ""}</b><i style="width:${p.gx / most * 100}%;background:${tint(p.x)}"></i></span><span><i style="width:${p.gy / most * 100}%;background:${tint(p.y)}"></i><b>${p.gy || ""}</b></span></div></div>`).join("")}</div><p class="note">Bars are the cards each bot handed over.</p></div>
    <div><h3>What bots wanted</h3><div class="wants">${[...RES].sort((x, y) => t.asks[y] - t.asks[x]).map((r) => `<div><p>${small(r)} <span class="cap1">${r}</span></p><div><span><i class="ask" style="width:${t.asks[r] / hot * 100}%"></i><b>${num(t.asks[r])}</b></span><span><i style="width:${t.puts[r] / hot * 100}%"></i><b>${num(t.puts[r])}</b></span></div></div>`).join("")}</div><p class="note keys"><i class="ask"></i>Offers asking for it <i></i>Offers giving it away</p></div></div>
    <div class="scroll" tabindex="0"><table class="cmp"><thead><tr><td></td>${order.map((c) => `<th scope="col"><a href="${botUrl(info.names[c].botId)}">${whois(info, c)}</a></th>`).join("")}</tr></thead><tbody>
      ${row("Offers made on its turn", (p) => p.offers)}${row("Offers at least one bot accepted", (p) => of(p.wanted, p.offers), 1, pc)}${row("Offers that became deals", (p) => of(p.closed, p.offers), 1, pc)}${row("Counter-offers made", (p) => p.counters)}${row("Said yes to other bots", (p) => of(p.yes, p.asked), 0, pc)}${row("Deals", (p) => p.deals, 1)}${row("Cards given", (p) => p.gave)}${row("Cards received", (p) => p.took)}${row("Deals with the bot in front", (p) => p.leader)}</tbody></table></div>
    ${deals.length ? `<h3>Every deal</h3><ol class="moms deals">${deals.slice(0, FIRST).map(line).join("")}</ol>${deals.length > FIRST ? `<details><summary>${plural(deals.length - FIRST, "more deal")}</summary><ol class="moms deals">${deals.slice(FIRST).map(line).join("")}</ol></details>` : ""}` : ""}</section>`;
}
