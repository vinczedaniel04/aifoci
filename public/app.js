const statusEl = document.getElementById("status");
const listEl = document.getElementById("list");

const TZ = "Europe/Budapest";
const OPEN_LEAGUES_KEY = "foci_open_leagues";
const OPEN_MATCHES_KEY = "foci_open_matches";
const OPEN_SECTIONS_KEY = "foci_open_sections";

function esc(value) {
 return String(value ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");
}

function factorial(n) {
 if (n <= 1) return 1;
 let result = 1;
 for (let i = 2; i <= n; i += 1) result *= i;
 return result;
}

function poisson(lambda, k) {
 return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);
}

function buildGoalMatrix(expectedHomeGoals, expectedAwayGoals) {
 const matrix = [];
 let maxProbability = 0;
 let topCell = "0-0";

 for (let home = 0; home <= 4; home += 1) {
  const row = [];
  for (let away = 0; away <= 4; away += 1) {
   const probability =
    poisson(expectedHomeGoals, home) * poisson(expectedAwayGoals, away);
   const percent = Number((probability * 100).toFixed(1));

   if (percent > maxProbability) {
    maxProbability = percent;
    topCell = `${home}-${away}`;
   }

   row.push({ home, away, percent });
  }
  matrix.push(row);
 }

 return { matrix, topCell };
}

function renderGoalMatrix(expectedHomeGoals, expectedAwayGoals, predictedScore) {
 const { matrix, topCell: poissonTop } = buildGoalMatrix(
  expectedHomeGoals,
  expectedAwayGoals
 );
 const topCell = predictedScore || poissonTop;

 let html = `
 <div class="matrix-wrap">
 <div class="matrix-title">Gólmátrix (0–4 gól)</div>
 <table class="matrix-table">
 <thead>
 <tr>
 <th>Hazai \\ Vendég</th>
 <th>0</th>
 <th>1</th>
 <th>2</th>
 <th>3</th>
 <th>4</th>
 </tr>
 </thead>
 <tbody>
 `;

 for (let home = 0; home < matrix.length; home += 1) {
  html += `<tr><th>${home}</th>`;
  for (let away = 0; away < matrix[home].length; away += 1) {
   const cell = matrix[home][away];
   const score = `${cell.home}-${cell.away}`;
   const topClass = score === topCell ? "top-prob" : "";
   html += `<td class="${topClass}">${cell.percent}%</td>`;
  }
  html += `</tr>`;
 }

 html += `
 </tbody>
 </table>
 <div class="matrix-note">A piros cella a tippelt eredmény. A százalékok egyszerű Poisson-közelítések, ezért eltérhetnek a fenti valószínűségektől.</div>
 </div>
 `;

 return html;
}

function formatCompetitionName(code, fallback) {
 const map = {
  CL: "Bajnokok Ligája",
  PL: "Premier League",
  PD: "La Liga",
  BL1: "Bundesliga",
  SA: "Serie A",
  FL1: "Ligue 1",
  PPL: "Primeira Liga",
  DED: "Eredivisie",
  ELC: "Championship",
  BSA: "Brazil Serie A",
  WC: "Világbajnokság"
 };

 return map[code] || fallback || code;
}

function groupByLeague(items) {
 const grouped = {};

 for (const item of items) {
  const key = item.competition_code || item.competition_name;
  if (!grouped[key]) {
   grouped[key] = {
    code: item.competition_code,
    name: formatCompetitionName(item.competition_code, item.competition_name),
    emblem: item.competition_emblem || "",
    items: []
   };
  }
  grouped[key].items.push(item);
 }

 return grouped;
}

function getMatchStatusBadge(item) {
 const status = (item.status || "").toUpperCase();

 if (status === "FINISHED") {
  return `<div class="finished-badge">LEJÁTSZVA</div>`;
 }

 if (status === "PAUSED") {
  return `
 <div class="half-badge">
 Félidő
 </div>
 `;
 }

 if (status === "LIVE" || status === "IN_PLAY") {
  return `
 <div class="live-badge">
 <span class="live-dot"></span>
 Élő
 </div>
 `;
 }

 return `<div class="scheduled-badge">KÖZELGŐ</div>`;
}

function createToggleSection(title, innerHtml, sectionId) {
 const isOpen = !!loadOpenState(OPEN_SECTIONS_KEY)[sectionId];

 return `
 <div class="toggle-area">
 <button class="toggle-btn" type="button" aria-expanded="${isOpen}" data-toggle-target="${esc(sectionId)}">
 <span>${esc(title)}</span>
 <span class="arrow small ${isOpen ? "open" : ""}"></span>
 </button>
 <div class="toggle-content ${isOpen ? "open" : ""}" id="${esc(sectionId)}">
 ${innerHtml}
 </div>
 </div>
 `;
}

function wireToggleButtons(rootEl) {
 const buttons = rootEl.querySelectorAll("[data-toggle-target]");

 buttons.forEach((btn) => {
  btn.addEventListener("click", (event) => {
   event.stopPropagation();

   const targetId = btn.getAttribute("data-toggle-target");
   const target = rootEl.querySelector(`#${CSS.escape(targetId)}`);
   if (!target) return;

   const nowOpen = target.classList.toggle("open");
   btn.setAttribute("aria-expanded", String(nowOpen));

   const arrow = btn.querySelector(".arrow");
   if (arrow) arrow.classList.toggle("open", nowOpen);

   const state = loadOpenState(OPEN_SECTIONS_KEY);
   state[targetId] = nowOpen;
   saveOpenState(OPEN_SECTIONS_KEY, state);
  });
 });
}

function loadOpenState(key) {
 try {
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) : {};
 } catch {
  return {};
 }
}

function saveOpenState(key, state) {
 try {
  localStorage.setItem(key, JSON.stringify(state));
 } catch {
  /* tele a tároló vagy tiltott, nem kritikus */
 }
}

function getMarketToneStyle(value) {
 const percent = Number(value || 0);

 if (percent >= 50) {
  return `
 background: linear-gradient(135deg, rgba(34, 197, 94, 0.22) 0%, rgba(59, 130, 246, 0.18) 55%, #050a12 100%);
 border-color: rgba(74, 222, 128, 0.45);
 box-shadow: inset 0 0 0 1px rgba(74, 222, 128, 0.12);
 `;
 }

 if (percent < 30) {
  return `
 background: linear-gradient(135deg, rgba(239, 68, 68, 0.20) 0%, rgba(59, 130, 246, 0.14) 55%, #050a12 100%);
 border-color: rgba(248, 113, 113, 0.35);
 box-shadow: inset 0 0 0 1px rgba(248, 113, 113, 0.10);
 `;
 }

 return `
 background: linear-gradient(135deg, rgba(250, 204, 21, 0.18) 0%, rgba(59, 130, 246, 0.14) 55%, #050a12 100%);
 border-color: rgba(250, 204, 21, 0.30);
 box-shadow: inset 0 0 0 1px rgba(250, 204, 21, 0.08);
 `;
}

function renderFormBadge(result) {
 const value = String(result || "").toUpperCase();

 let className = "form-badge form-badge-draw";
 let label = "D";

 if (value === "GY") {
  className = "form-badge form-badge-win";
  label = "GY";
 } else if (value === "V") {
  className = "form-badge form-badge-loss";
  label = "V";
 } else if (value === "D") {
  className = "form-badge form-badge-draw";
  label = "D";
 }

 return `<span class="${className}">${label}</span>`;
}

function normalizeLastFiveForm(form) {
 const items = Array.isArray(form) ? form : [];

 return items
  .map((x) => String(x || "").toUpperCase())
  .filter((x) => ["GY", "D", "V"].includes(x))
  .slice(0, 5);
}

function renderInlineTeamForm(form) {
 const items = normalizeLastFiveForm(form);

 if (!items.length) {
  return `<div class="inline-team-form empty">Nincs adat</div>`;
 }

 return `
 <div class="inline-team-form">
 ${items.map(renderFormBadge).join("")}
 </div>
 `;
}

function render1X2Row(item) {
 const home = Number(item.predicted_home_win_probability || 0);
 const draw = Number(item.predicted_draw_probability || 0);
 const away = Number(item.predicted_away_win_probability || 0);
 const max = Math.max(home, draw, away);

 const homeStyle = getMarketToneStyle(home);
 const drawStyle = getMarketToneStyle(draw);
 const awayStyle = getMarketToneStyle(away);

 return `
 <div class="market-row">
 <div class="market-pill ${home === max ? "active" : ""}" style="${homeStyle}">
 <div class="market-left">
 ${
  item.home_team_crest
   ? `<img src="${esc(item.home_team_crest)}" class="market-logo" alt="${esc(item.home_team_name)}">`
   : `<span class="market-short">1</span>`
 }
 </div>
 <div class="market-right">${home.toFixed(0)}%</div>
 </div>

 <div class="market-pill draw ${draw === max ? "active" : ""}" style="${drawStyle}">
 <div class="market-left">X</div>
 <div class="market-right">${draw.toFixed(0)}%</div>
 </div>

 <div class="market-pill ${away === max ? "active" : ""}" style="${awayStyle}">
 <div class="market-left">
 ${
  item.away_team_crest
   ? `<img src="${esc(item.away_team_crest)}" class="market-logo" alt="${esc(item.away_team_name)}">`
   : `<span class="market-short">2</span>`
 }
 </div>
 <div class="market-right">${away.toFixed(0)}%</div>
 </div>
 </div>
 `;
}

function createMatchCard(item) {
 const statusBadge = getMatchStatusBadge(item);

 const status = (item.status || "").toUpperCase();
 const isFinished = status === "FINISHED";
 const isLive = ["LIVE", "IN_PLAY", "PAUSED"].includes(status);

 const homeGoals = isFinished ? (item.actual_home_goals ?? 0) : (item.live_home ?? 0);
 const awayGoals = isFinished ? (item.actual_away_goals ?? 0) : (item.live_away ?? 0);
 const showScore = isFinished || isLive;

 const htHome = item.half_time_home ?? null;
 const htAway = item.half_time_away ?? null;
 const hasHalfTime = htHome != null && htAway != null;

 const resultLine = isFinished
  ? `<div class="time"><b>Végeredmény:</b> ${homeGoals} - ${awayGoals} ${hasHalfTime ? `(${htHome}-${htAway})` : ""}</div>`
  : `<div class="time">Kezdés: ${new Date(item.match_date).toLocaleString("hu-HU", { timeZone: TZ })}</div>`;

 const totalGoals = (
  Number(item.predicted_home_goals || 0) + Number(item.predicted_away_goals || 0)
 ).toFixed(2);

 const bttsText = item.final_btts_tip === "IGEN" ? "Igen" : "Nem";

 const htGoalsDisplay = item.predicted_ht_goals != null ? item.predicted_ht_goals : "-";
 const htTipDisplay = item.final_ht_over05_tip
  ? `${item.final_ht_over05_tip} (${item.predicted_ht_over05_probability ?? "-"}%)`
  : "-";

 const detailHtml = `
 <div class="detail-grid">
 <div class="detail-box">
 <span class="label">Legvalószínűbb eredmény</span>
 <strong>${esc(item.predicted_score || "-")}</strong>
 </div>
 <div class="detail-box">
 <span class="label">1. félidő várható gól</span>
 <strong>${esc(htGoalsDisplay)}</strong>
 </div>
 <div class="detail-box">
 <span class="label">1. félidő 0.5 gól</span>
 <strong>${esc(htTipDisplay)}</strong>
 </div>
 <div class="detail-box">
 <span class="label">Hazai győzelem</span>
 <strong>${item.predicted_home_win_probability ?? "-"}%</strong>
 </div>
 <div class="detail-box">
 <span class="label">Döntetlen</span>
 <strong>${item.predicted_draw_probability ?? "-"}%</strong>
 </div>
 <div class="detail-box">
 <span class="label">Vendég győzelem</span>
 <strong>${item.predicted_away_win_probability ?? "-"}%</strong>
 </div>
 <div class="detail-box">
 <span class="label">Over 2.5 valószínűség</span>
 <strong>${item.predicted_over25_probability ?? "-"}%</strong>
 </div>
 <div class="detail-box">
 <span class="label">Mindkét csapat gól valószínűség</span>
 <strong>${item.predicted_btts_probability ?? "-"}%</strong>
 </div>
 </div>
 <div class="explanation">${esc(item.explanation || "")}</div>
 `;

 const goalMatrixHtml = renderGoalMatrix(
  Number(item.predicted_home_goals || 0),
  Number(item.predicted_away_goals || 0),
  item.predicted_score || ""
 );

 const matchKey = String(item.match_id);
 const openMatches = loadOpenState(OPEN_MATCHES_KEY);
 const isOpen = !!openMatches[matchKey];

 const card = document.createElement("div");
 card.className = "card match-card";

 card.innerHTML = `
 <button class="match-header" type="button">
 <div class="match-header-top">
 ${statusBadge}
 <span class="arrow ${isOpen ? "open" : ""}"></span>
 </div>

 <div class="teams-row">
 <div class="team-side">
 ${
  item.home_team_crest
   ? `<img src="${esc(item.home_team_crest)}" class="team-logo" alt="${esc(item.home_team_name)}">`
   : ""
 }
 <div class="team-name-wrap">
 <span class="team-name">${esc(item.home_team_name)}</span>
 ${renderInlineTeamForm(item.home_form)}
 </div>
 </div>

 <div class="vs-block">
 ${
  showScore
   ? `
 <div class="score-line">
 <span class="team-score">${homeGoals}</span>
 <span class="vs">:</span>
 <span class="team-score">${awayGoals}</span>
 </div>
 ${hasHalfTime ? `<span class="half-time-score">(${htHome}-${htAway})</span>` : ""}
 `
   : `<div class="vs">vs</div>`
 }
 </div>

 <div class="team-side away-side">
 <div class="team-name-wrap away-name-wrap">
 <span class="team-name">${esc(item.away_team_name)}</span>
 ${renderInlineTeamForm(item.away_form)}
 </div>
 ${
  item.away_team_crest
   ? `<img src="${esc(item.away_team_crest)}" class="team-logo" alt="${esc(item.away_team_name)}">`
   : ""
 }
 </div>
 </div>

 ${resultLine}
 </button>

 <div class="match-body ${isOpen ? "open" : ""}">
 ${render1X2Row(item)}

 <div class="compact-grid">
 <div class="compact-box">
 <span class="label">Várható gólszám</span>
 <strong>${totalGoals}</strong>
 </div>

 <div class="compact-box">
 <span class="label">2,5 gól</span>
 <strong>${esc(item.final_over25_tip ?? "-")}</strong>
 </div>

 <div class="compact-box">
 <span class="label">Mindkét csapat gól</span>
 <strong>${bttsText}</strong>
 </div>
 </div>

 ${createToggleSection("AI részletes tipp", detailHtml, `toggle-${matchKey}-detail`)}
 ${createToggleSection("Gólmátrix", goalMatrixHtml, `toggle-${matchKey}-matrix`)}
 </div>
 `;

 const headerBtn = card.querySelector(".match-header");
 const body = card.querySelector(".match-body");
 const arrow = card.querySelector(".match-header .arrow");

 headerBtn.addEventListener("click", () => {
  const nowOpen = body.classList.toggle("open");
  arrow.classList.toggle("open", nowOpen);

  const current = loadOpenState(OPEN_MATCHES_KEY);
  current[matchKey] = nowOpen;
  saveOpenState(OPEN_MATCHES_KEY, current);
 });

 wireToggleButtons(card);
 return card;
}

function createLeagueBlock(league) {
 const openState = loadOpenState(OPEN_LEAGUES_KEY);
 const isOpen = !!openState[league.code];

 const liveCount = league.items.filter((x) =>
  ["LIVE", "IN_PLAY", "PAUSED"].includes((x.status || "").toUpperCase())
 ).length;

 const finishedCount = league.items.filter(
  (x) => (x.status || "").toUpperCase() === "FINISHED"
 ).length;

 const wrapper = document.createElement("section");
 wrapper.className = "league-block";

 const header = document.createElement("button");
 header.className = "league-header";

 header.innerHTML = `
 <span class="league-title-wrap">
 ${league.emblem ? `<img src="${esc(league.emblem)}" class="league-logo" alt="${esc(league.name)}">` : ""}
 <span>${esc(league.name)}</span>
 </span>

 <span class="league-meta">
 ${liveCount > 0 ? `<span class="league-live-pill">${liveCount} élő</span>` : ""}
 <span class="league-toggle-text">${league.items.length} meccs • ${finishedCount} lejátszva</span>
 <span class="arrow ${isOpen ? "open" : ""}"></span>
 </span>
 `;

 const content = document.createElement("div");
 content.className = "league-content";
 if (isOpen) content.classList.add("open");

 for (const item of league.items) {
  content.appendChild(createMatchCard(item));
 }

 header.addEventListener("click", () => {
  content.classList.toggle("open");
  const nowOpen = content.classList.contains("open");

  const arrow = header.querySelector(".arrow");
  if (arrow) arrow.classList.toggle("open", nowOpen);

  const currentState = loadOpenState(OPEN_LEAGUES_KEY);
  currentState[league.code] = nowOpen;
  saveOpenState(OPEN_LEAGUES_KEY, currentState);
 });

 wrapper.appendChild(header);
 wrapper.appendChild(content);

 return wrapper;
}

async function loadSavedAiTicket() {
 try {
  const res = await fetch("/.netlify/functions/read-ai-ticket");
  const data = await res.json();

  if (!res.ok) {
   throw new Error(data.error || "Nem sikerült betölteni az AI ticketet");
  }

  return data;
 } catch (err) {
  console.error("AI ticket load error:", err.message);
  return { ticket: null, picks: [] };
 }
}

function renderSavedAiTicket(data) {
 const container = document.getElementById("ai-ticket");
 if (!container) return;

 const ticket = data?.ticket || null;
 const picks = data?.picks || [];

 if (!ticket || !picks.length) {
  container.innerHTML = `<div class="ticket-empty">Nincs mai AI szelvény</div>`;
  return;
 }

 const hits = Number(ticket.hits || 0);
 const total = Number(ticket.total_picks || picks.length || 0);
 const settledCount = picks.filter((p) => p.is_hit !== null).length;

 const headerBadge = ticket.is_full_hit
  ? "🔥 FULL HIT"
  : `${hits}/${total}`;

 const header = `
 <div class="ticket-pick">
 <div class="ticket-pick-text">
 <strong>${esc(ticket.title || "Mai AI Tippmix")}</strong><br>
 <small>Értékelt tippek: ${settledCount}/${total}</small>
 </div>
 <div class="ticket-pick-strength">${headerBadge}</div>
 </div>
 `;

 const picksHtml = picks
  .map((pick) => {
   let badge = `${Number(pick.pick_value || 0).toFixed(0)}%`;

   if (pick.is_hit === true) badge = "✅";
   if (pick.is_hit === false) badge = "❌";

   return `
 <div class="ticket-pick">
 <div class="ticket-pick-text">
 ${esc(pick.home_team_name)} - ${esc(pick.away_team_name)}<br>
 <small>${esc(pick.pick_label)}</small>
 </div>
 <div class="ticket-pick-strength">${badge}</div>
 </div>
 `;
  })
  .join("");

 container.innerHTML = header + picksHtml;
}

function renderData(payload) {
 const items = payload.predictions || [];
 const grouped = groupByLeague(items);
 const leagues = Object.values(grouped);


 const newList = document.createElement("div");

 if (!items.length) {
  if (statusEl) statusEl.textContent = "Nincs mai predikció az adatbázisban.";
  listEl.innerHTML = "";
  return;
 }

 leagues.forEach((league) => {
  const block = createLeagueBlock(league);
  newList.appendChild(block);
 });

 listEl.replaceChildren(...newList.childNodes);
}

async function loadPredictions(silent = false) {
 if (!silent && statusEl) {
  statusEl.textContent = "Betöltés...";
 }

 try {
  const [response, ticketData] = await Promise.all([
   fetch("/.netlify/functions/read-predictions"),
   loadSavedAiTicket()
  ]);

  const data = await response.json();

  if (!response.ok) {
   throw new Error(data.error || "Szerverhiba");
  }

  renderData(data);
  renderSavedAiTicket(ticketData);

  if (statusEl) {
   const time = new Date().toLocaleTimeString("hu-HU", { timeZone: TZ });
   statusEl.textContent = `Frissítve: ${time} • ${(data.predictions || []).length} mai meccs`;
  }

  return data;
 } catch (error) {
  console.error("Load predictions error:", error);

  if (statusEl) {
   statusEl.textContent = error.message || "Hiba történt.";
  }

  return null;
 }
}

function hasLiveMatchInPayload(payload) {
 const items = payload?.predictions || [];

 return items.some((item) =>
  ["LIVE", "IN_PLAY", "PAUSED"].includes((item.status || "").toUpperCase())
 );
}

let refreshTimer = null;

function scheduleRefresh(hasLive) {
 if (refreshTimer) clearTimeout(refreshTimer);
 refreshTimer = setTimeout(refreshFrontendData, hasLive ? 45000 : 300000);
}

async function refreshFrontendData() {
 refreshTimer = null;

 // háttérben lévő fülön nem pörgetjük a szervert
 if (document.hidden) return;

 const data = await loadPredictions(true);
 scheduleRefresh(hasLiveMatchInPayload(data));
}

function setupTicketToggle() {
 const toggle = document.getElementById("ticketToggle");
 const el = document.getElementById("ai-ticket");
 const arrow = document.getElementById("ticketArrow");
 if (!toggle || !el) return;

 const flip = () => {
  const nowOpen = el.style.display === "none" || el.style.display === "";
  el.style.display = nowOpen ? "block" : "none";
  toggle.setAttribute("aria-expanded", String(nowOpen));
  if (arrow) arrow.textContent = nowOpen ? "▲" : "▼";
 };

 toggle.addEventListener("click", flip);
 toggle.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
   event.preventDefault();
   flip();
  }
 });
}

document.addEventListener("visibilitychange", () => {
 if (!document.hidden && !refreshTimer) {
  refreshFrontendData();
 }
});

window.addEventListener("DOMContentLoaded", async () => {
 setupTicketToggle();

 const firstData = await loadPredictions(false);
 scheduleRefresh(hasLiveMatchInPayload(firstData));
});
