const { createClient } = require("@supabase/supabase-js");

const crypto = require("crypto");

function safeEqual(a, b) {
 const x = Buffer.from(String(a));
 const y = Buffer.from(String(b));
 return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isInternalAuthorized(event) {
 const expected = process.env.INTERNAL_TOKEN;
 if (!expected) return true;
 const headers = event?.headers || {};
 const provided = headers["x-internal-token"] || headers["X-Internal-Token"] || "";
 return safeEqual(provided, expected);
}

exports.handler = async function (event) {
 if (!isInternalAuthorized(event)) {
  return {
   statusCode: 401,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({ error: "Nincs jogosultság." })
  };
 }

 // ?mode=live: csak az élő állás / végeredmény / találatok átvezetése (nincs új predikció, nincs szelvénykészítés)
 const liveOnly = String(event?.queryStringParameters?.mode || "") === "live";

 try {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
   return {
    statusCode: 500,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
     error: "Hiányzó SUPABASE_URL vagy SUPABASE_SERVICE_ROLE_KEY"
    })
   };
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  function getLogicalDates() {
   const now = new Date();
   now.setHours(now.getHours() - 6);

   const todayStr = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`;

   const tomorrow = new Date(now);
   tomorrow.setDate(tomorrow.getDate() + 1);
   const tomorrowStr = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, "0")}-${String(tomorrow.getUTCDate()).padStart(2, "0")}`;

   const startOfDay = `${todayStr}T00:00:00.000Z`;
   const endOfDay = `${tomorrowStr}T06:00:00.000Z`;

   return { matchDay: todayStr, startOfDay, endOfDay };
  }

  function getSeasonStartYearUtc() {
   const now = new Date();
   const year = now.getUTCFullYear();
   const month = now.getUTCMonth() + 1;

   return month >= 7 ? year : year - 1;
  }

  const { matchDay, startOfDay, endOfDay } = getLogicalDates();
  const season = getSeasonStartYearUtc();

  function factorial(n) {
   if (n <= 1) return 1;
   let result = 1;
   for (let i = 2; i <= n; i += 1) result *= i;
   return result;
  }

  function poisson(lambda, k) {
   return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);
  }

  function clamp(value, min, max) {
   return Math.max(min, Math.min(max, value));
  }

  function softCapRate(ratePercent) {
   const safe = Math.min(Number(ratePercent || 0), 72);
   return safe / 100;
  }

  function regressTowardMean(value, mean = 1.55, strength = 0.35) {
   return (value * (1 - strength)) + (mean * strength);
  }

  function safeFormArray(value) {
   return Array.isArray(value) ? value.slice(0, 5) : [];
  }

  const { data: settingsRow, error: settingsError } = await supabase
   .from("model_settings")
   .select("*")
   .eq("is_active", true)
   .order("updated_at", { ascending: false })
   .limit(1)
   .maybeSingle();

  if (settingsError) throw settingsError;
  if (!settingsRow) throw new Error("Nincs aktív model_settings sor.");

  function predictMatch(match, homeForm, awayForm, settings) {
   const homeAttackRaw = Number(homeForm.avg_goals_for_home ?? homeForm.avg_goals_for ?? 1.3);
   const homeDefenseRaw = Number(homeForm.avg_goals_against_home ?? homeForm.avg_goals_against ?? 1.2);

   const awayAttackRaw = Number(awayForm.avg_goals_for_away ?? awayForm.avg_goals_for ?? 1.1);
   const awayDefenseRaw = Number(awayForm.avg_goals_against_away ?? awayForm.avg_goals_against ?? 1.1);

   const homeLast10Attack = Number(homeForm.last10_avg_goals_for ?? 1.35);
   const awayLast10Attack = Number(awayForm.last10_avg_goals_for ?? 1.25);

   const homeLast10Defense = Number(homeForm.last10_avg_goals_against ?? 1.2);
   const awayLast10Defense = Number(awayForm.last10_avg_goals_against ?? 1.2);

   const homeOverTrend = Number(homeForm.last10_over25_rate ?? 50);
   const awayOverTrend = Number(awayForm.last10_over25_rate ?? 50);

   const homeBttsTrend = Number(homeForm.last10_btts_rate ?? 50);
   const awayBttsTrend = Number(awayForm.last10_btts_rate ?? 50);

   const homeWinRate = softCapRate(homeForm.home_win_rate);
   const awayWinRate = softCapRate(awayForm.away_win_rate);

   const homeLeagueStrength = Number(homeForm.source_league_strength ?? 0.90);
   const awayLeagueStrength = Number(awayForm.source_league_strength ?? 0.90);

   const meanRegression = Number(settings.mean_regression_strength || 0.35);
   const formBoost = Number(settings.form_boost_weight || 0.35);

   const over25Threshold = Number(settings.over25_threshold ?? 0.58);
   const bttsThreshold = Number(settings.btts_threshold ?? 0.58);
   const htOverThreshold = Number(settings.ht_over05_threshold ?? 0.68) * 100;
   const minTotalGoalsForOver = Number(settings.min_total_goals_for_over ?? 2.5);
   const minTeamGoalForBtts = Number(settings.min_team_goal_for_btts ?? 0.90);

   const homeAttack = regressTowardMean(homeAttackRaw, 1.70, meanRegression) * homeLeagueStrength;
   const awayAttack = regressTowardMean(awayAttackRaw, 1.45, meanRegression) * awayLeagueStrength;

   const homeDefense = regressTowardMean(homeDefenseRaw, 1.10, 0.32) / homeLeagueStrength;
   const awayDefense = regressTowardMean(awayDefenseRaw, 1.10, 0.32) / awayLeagueStrength;

   const homeStrengthBoost = (homeWinRate - awayWinRate) * 0.045;
   const leagueBalanceBoost = (homeLeagueStrength - awayLeagueStrength) * 0.06;
   const homeAdvantage = Number(settings.home_advantage || 0.05) * 0.7;

   let expectedHomeGoals =
    (homeAttack * Number(settings.home_attack_weight || 0.52)) +
    (awayDefense * Number(settings.away_defense_weight || 0.48)) +
    homeAdvantage +
    homeStrengthBoost +
    leagueBalanceBoost;

   let expectedAwayGoals =
    (awayAttack * Number(settings.away_attack_weight || 0.52)) +
    (homeDefense * Number(settings.home_defense_weight || 0.48)) -
    (homeStrengthBoost * 0.08) -
    (leagueBalanceBoost * 0.12);

   expectedHomeGoals += (homeLast10Attack - 1.3) * formBoost;
   expectedAwayGoals += (awayLast10Attack - 1.2) * formBoost;

   expectedHomeGoals += (awayLast10Defense - 1.2) * 0.25;
   expectedAwayGoals += (homeLast10Defense - 1.2) * 0.25;

   if ((homeOverTrend + awayOverTrend) / 2 > 65) {
    expectedHomeGoals += 0.2;
    expectedAwayGoals += 0.2;
   }

   if ((homeBttsTrend + awayBttsTrend) / 2 > 60) {
    expectedHomeGoals += 0.15;
    expectedAwayGoals += 0.15;
   }

   const bothStrong =
    homeLeagueStrength >= 0.93 &&
    awayLeagueStrength >= 0.93 &&
    awayAttackRaw >= 1.45 &&
    homeAttackRaw >= 1.45;

   if (bothStrong) {
    const diff = expectedHomeGoals - expectedAwayGoals;

    if (Math.abs(diff) > 0.18) {
     const correctedDiff = diff * 0.58;
     const avg = (expectedHomeGoals + expectedAwayGoals) / 2;

     expectedHomeGoals = avg + correctedDiff / 2;
     expectedAwayGoals = avg - correctedDiff / 2;
    }
   }

   const teamGap =
    Math.abs(homeAttackRaw - awayAttackRaw) +
    Math.abs(homeDefenseRaw - awayDefenseRaw);

   if (teamGap < 0.45) {
    const avg = (expectedHomeGoals + expectedAwayGoals) / 2;

    expectedHomeGoals = (expectedHomeGoals * 0.6) + (avg * 0.4);
    expectedAwayGoals = (expectedAwayGoals * 0.6) + (avg * 0.4);
   }

   // opcionális, tanult gól-skála (train-model); ha az oszlop nincs, 1-gyel szorzunk
   expectedHomeGoals *= Number(settings.home_goal_scale || 1);
   expectedAwayGoals *= Number(settings.away_goal_scale || 1);

   expectedHomeGoals = clamp(Number(expectedHomeGoals.toFixed(2)), 0.85, 3.2);
   expectedAwayGoals = clamp(Number(expectedAwayGoals.toFixed(2)), 0.70, 2.9);

   let bestProbability = 0;
   let bestScore = "1-1";

   let over25 = 0;
   let btts = 0;
   let homeWin = 0;
   let draw = 0;
   let awayWin = 0;

   const scoreCandidates = [];
   const rho = 0.13;

   for (let h = 0; h <= 6; h += 1) {
    for (let a = 0; a <= 6; a += 1) {
     let baseP = poisson(expectedHomeGoals, h) * poisson(expectedAwayGoals, a);

     if (h === 0 && a === 0) {
      baseP *= (1 - expectedHomeGoals * expectedAwayGoals * rho);
     } else if (h === 0 && a === 1) {
      baseP *= (1 + expectedHomeGoals * rho);
     } else if (h === 1 && a === 0) {
      baseP *= (1 + expectedAwayGoals * rho);
     } else if (h === 1 && a === 1) {
      baseP *= (1 - rho);
     }

     let adjusted = Math.max(0, baseP);
     if (h === a) {
      adjusted *= 1.15;
     }

     scoreCandidates.push({
      home: h,
      away: a,
      score: `${h}-${a}`,
      total: h + a,
      btts: h > 0 && a > 0,
      probability: baseP,
      adjusted
     });

     if (adjusted > bestProbability) {
      bestProbability = adjusted;
      bestScore = `${h}-${a}`;
     }

     if (h + a >= 3) over25 += adjusted;
     if (h > 0 && a > 0) btts += adjusted;

     if (h > a) homeWin += adjusted;
     else if (h === a) draw += adjusted;
     else awayWin += adjusted;
    }
   }

   const probabilitySum = homeWin + draw + awayWin;

   if (probabilitySum > 0) {
    homeWin /= probabilitySum;
    draw /= probabilitySum;
    awayWin /= probabilitySum;
    // az Over és a BTTS valószínűséget is ugyanazzal az összeggel normalizáljuk
    over25 /= probabilitySum;
    btts /= probabilitySum;
   }

   const totalGoals = expectedHomeGoals + expectedAwayGoals;

   let finalOver25Tip = "2,5 ALATT";
   if (over25 >= over25Threshold && totalGoals >= minTotalGoalsForOver) {
    finalOver25Tip = "2,5 FELETT";
   }

   let finalBttsTip = "NEM";
   if (
    btts >= bttsThreshold &&
    expectedHomeGoals >= minTeamGoalForBtts &&
    expectedAwayGoals >= minTeamGoalForBtts
   ) {
    finalBttsTip = "IGEN";
   }

   function isScoreCompatible(candidate) {
    if (finalOver25Tip === "2,5 FELETT" && candidate.total < 3) return false;
    if (finalOver25Tip === "2,5 ALATT" && candidate.total >= 3) return false;

    if (finalBttsTip === "IGEN" && !candidate.btts) return false;
    if (finalBttsTip === "NEM" && candidate.btts) return false;

    return true;
   }

   const compatibleScore = scoreCandidates
    .filter(isScoreCompatible)
    .sort((a, b) => b.adjusted - a.adjusted)[0];

   if (compatibleScore) {
    bestScore = compatibleScore.score;
   }

   let predicted1x2Pick = "DRAW";
   if (homeWin > draw && homeWin > awayWin) predicted1x2Pick = "HOME";
   else if (awayWin > homeWin && awayWin > draw) predicted1x2Pick = "AWAY";

   // --- FÉLIDEI STATISZTIKÁK SZÁMÍTÁSA ---
   const homeHtRate = Number(homeForm.last10_ht_over05_rate ?? 65);
   const awayHtRate = Number(awayForm.last10_ht_over05_rate ?? 65);
   const avgHtRate = (homeHtRate + awayHtRate) / 2;

   const expectedHtGoals = Number((totalGoals * 0.41).toFixed(2));
   const probHt0 = Math.exp(-expectedHtGoals);
   const rawHtOver05Prob = (1 - probHt0) * 100;

   const predictedHtOver05Prob = clamp(
    Number(((rawHtOver05Prob * 0.7) + (avgHtRate * 0.3)).toFixed(1)),
    10,
    95
   );

   const finalHtOver05Tip = predictedHtOver05Prob >= htOverThreshold ? "0,5 FELETT" : "0,5 ALATT";

   return {
    predicted_score: bestScore,
    predicted_home_goals: Number(expectedHomeGoals.toFixed(2)),
    predicted_away_goals: Number(expectedAwayGoals.toFixed(2)),
    predicted_total_goals: Number(totalGoals.toFixed(2)),
    predicted_ht_goals: expectedHtGoals,
    predicted_ht_over05_probability: predictedHtOver05Prob,
    final_ht_over05_tip: finalHtOver05Tip,
    predicted_over25_probability: Number((over25 * 100).toFixed(2)),
    predicted_btts_probability: Number((btts * 100).toFixed(2)),
    predicted_home_win_probability: Number((homeWin * 100).toFixed(2)),
    predicted_draw_probability: Number((draw * 100).toFixed(2)),
    predicted_away_win_probability: Number((awayWin * 100).toFixed(2)),
    predicted_1x2_pick: predicted1x2Pick,
    final_over25_tip: finalOver25Tip,
    final_btts_tip: finalBttsTip,
    used_home_advantage: homeAdvantage,
    used_over25_threshold: Number((over25Threshold * 100).toFixed(2)),
    used_btts_threshold: Number((bttsThreshold * 100).toFixed(2)),
    explanation: ""
   };
  }

  function getActual1x2Result(match) {
   const homeGoals = match.full_time_home;
   const awayGoals = match.full_time_away;

   if (homeGoals == null || awayGoals == null) return null;

   if (homeGoals > awayGoals) return "HOME";
   if (awayGoals > homeGoals) return "AWAY";
   return "DRAW";
  }

  async function saveAiTicketIfMissing() {
   const { data: existingTicket, error: existingTicketError } = await supabase
    .from("ai_tickets")
    .select("id, ticket_day")
    .eq("ticket_day", matchDay)
    .maybeSingle();

   if (existingTicketError) throw existingTicketError;

   if (existingTicket) {
    return {
     created: false,
     already_exists: true,
     ticket_id: existingTicket.id
    };
   }

   const { data: todayPredictions, error: todayPredictionsError } = await supabase
    .from("predictions_history")
    .select("*")
    .gte("match_date", startOfDay)
    .lte("match_date", endOfDay)
    .order("match_date", { ascending: true });

   if (todayPredictionsError) throw todayPredictionsError;

   const rows = todayPredictions || [];
   const candidates = [];

   const VOID_MATCH_STATUSES = ["POSTPONED", "CANCELLED", "SUSPENDED"];
   const nowMs = Date.now();

   const activeMatches = (matches || []).filter(
    (m) => !VOID_MATCH_STATUSES.includes((m.status || "").toUpperCase())
   );

   if (activeMatches.length === 0) {
    return { created: false, reason: "Nincs mai meccs" };
   }

   const coverage = rows.length / activeMatches.length;

   const firstKickoff = activeMatches
    .map((m) => new Date(m.match_date).getTime())
    .filter((time) => time > nowMs)
    .sort((a, b) => a - b)[0];

   const minutesToFirstKickoff = firstKickoff ? (firstKickoff - nowMs) / 60000 : -1;

   // Várunk, amíg a mai meccsek legalább 80%-ára van predikció, de legkésőbb
   // az első kezdés előtt 60 perccel elkészítjük a szelvényt a meglévőkből.
   if (coverage < 0.8 && minutesToFirstKickoff > 60) {
    return {
     created: false,
     waiting: true,
     reason: `Még gyűlnek a predikciók (${rows.length}/${activeMatches.length})`
    };
   }

   // csak olyan meccs kerülhet a szelvényre, ami még nem kezdődött el
   const notStartedRows = rows.filter(
    (row) =>
     new Date(row.match_date).getTime() > nowMs &&
     ["TIMED", "SCHEDULED"].includes((row.status || "").toUpperCase())
   );

   function addCandidate({
    row,
    pickType,
    pickLabel,
    pickValue,
    confidence,
    marketGroup
   }) {
    candidates.push({
     match_id: row.match_id,
     competition_code: row.competition_code,
     home_team_name: row.home_team_name,
     away_team_name: row.away_team_name,
     pick_type: pickType,
     pick_label: pickLabel,
     pick_value: Number(pickValue.toFixed(2)),
     confidence: Number(confidence.toFixed(2)),
     market_group: marketGroup
    });
   }

   for (const row of notStartedRows) {
    const homeProb = Number(row.predicted_home_win_probability || 0);
    const drawProb = Number(row.predicted_draw_probability || 0);
    const awayProb = Number(row.predicted_away_win_probability || 0);
    const overProb = Number(row.predicted_over25_probability || 0);
    const bttsProb = Number(row.predicted_btts_probability || 0);

    const expectedHomeGoals = Number(row.predicted_home_goals || 0);
    const expectedAwayGoals = Number(row.predicted_away_goals || 0);
    const totalGoals = expectedHomeGoals + expectedAwayGoals;

    const overThreshold = Number(row.used_over25_threshold || 60);
    const bttsThreshold = Number(row.used_btts_threshold || 60);

    const best1x2 = Math.max(homeProb, drawProb, awayProb);
    const secondBest1x2 = [homeProb, drawProb, awayProb]
     .sort((a, b) => b - a)[1];

    const gap1x2 = best1x2 - secondBest1x2;

    if (
     row.predicted_1x2_pick === "HOME" &&
     homeProb >= 47 &&
     gap1x2 >= 5
    ) {
     addCandidate({
      row,
      pickType: "HOME_WIN",
      pickLabel: "Hazai győzelem",
      pickValue: homeProb,
      confidence: homeProb + gap1x2 * 0.7,
      marketGroup: "1X2"
     });
    }

    if (
     row.predicted_1x2_pick === "AWAY" &&
     awayProb >= 47 &&
     gap1x2 >= 5
    ) {
     addCandidate({
      row,
      pickType: "AWAY_WIN",
      pickLabel: "Vendég győzelem",
      pickValue: awayProb,
      confidence: awayProb + gap1x2 * 0.7,
      marketGroup: "1X2"
     });
    }

    if (
     row.predicted_1x2_pick === "DRAW" &&
     drawProb >= 33 &&
     gap1x2 >= 1.0
    ) {
     addCandidate({
      row,
      pickType: "DRAW",
      pickLabel: "Döntetlen",
      pickValue: drawProb,
      confidence: drawProb + gap1x2 * 0.6,
      marketGroup: "1X2"
     });
    }

    if (
     row.final_over25_tip === "2,5 FELETT" &&
     overProb >= overThreshold
    ) {
     addCandidate({
      row,
      pickType: "OVER25",
      pickLabel: "Over 2.5",
      pickValue: overProb,
      confidence: overProb + Math.max(0, totalGoals - 2.5) * 8,
      marketGroup: "GOALS"
     });
    }

    if (
     row.final_btts_tip === "IGEN" &&
     bttsProb >= bttsThreshold
    ) {
     addCandidate({
      row,
      pickType: "BTTS_YES",
      pickLabel: "Mindkét csapat gól",
      pickValue: bttsProb,
      confidence:
       bttsProb +
       Math.min(expectedHomeGoals, expectedAwayGoals) * 4,
      marketGroup: "BTTS"
     });
    }
   }

   const sortedCandidates = candidates.sort((a, b) => b.confidence - a.confidence);

   const finalPicks = [];
   const usedExactPick = new Set();
   const picksPerMatch = new Map();
   const usedMarketPerMatch = new Set();

   for (const pick of sortedCandidates) {
    const exactKey = `${pick.match_id}_${pick.pick_type}`;
    const marketKey = `${pick.match_id}_${pick.market_group}`;

    if (usedExactPick.has(exactKey)) continue;

    const currentMatchPickCount = picksPerMatch.get(pick.match_id) || 0;

    if (currentMatchPickCount >= 2) continue;
    if (usedMarketPerMatch.has(marketKey)) continue;

    if (finalPicks.length >= 4 && pick.confidence < 58) continue;

    finalPicks.push(pick);
    usedExactPick.add(exactKey);
    usedMarketPerMatch.add(marketKey);
    picksPerMatch.set(pick.match_id, currentMatchPickCount + 1);

    if (finalPicks.length >= 5) break;
   }

   if (finalPicks.length < 3) {
    for (const pick of sortedCandidates) {
     const exactKey = `${pick.match_id}_${pick.pick_type}`;
     const marketKey = `${pick.match_id}_${pick.market_group}`;

     if (usedExactPick.has(exactKey)) continue;

     const currentMatchPickCount = picksPerMatch.get(pick.match_id) || 0;

     if (currentMatchPickCount >= 2) continue;
     if (usedMarketPerMatch.has(marketKey)) continue;
     if (pick.confidence < 52) continue;

     finalPicks.push(pick);
     usedExactPick.add(exactKey);
     usedMarketPerMatch.add(marketKey);
     picksPerMatch.set(pick.match_id, currentMatchPickCount + 1);

     if (finalPicks.length >= 3) break;
    }
   }

   if (finalPicks.length < 1) {
    return {
     created: false,
     reason: "Nincs elég vállalható train-model alapján jóváhagyott tipp a mai napra",
     candidate_count: candidates.length
    };
   }

   const { data: ticketInsert, error: ticketInsertError } = await supabase
    .from("ai_tickets")
    .insert({
     ticket_day: matchDay,
     title: "Mai AI Tippmix",
     total_picks: finalPicks.length,
     hits: 0,
     is_full_hit: false
    })
    .select()
    .single();

   if (ticketInsertError) {
    // párhuzamos futás már létrehozta a mai szelvényt (egyedi index esetén)
    if (ticketInsertError.code === "23505") {
     return { created: false, already_exists: true };
    }
    throw ticketInsertError;
   }

   const pickRows = finalPicks.map((pick) => ({
    ticket_id: ticketInsert.id,
    match_id: pick.match_id,
    competition_code: pick.competition_code,
    home_team_name: pick.home_team_name,
    away_team_name: pick.away_team_name,
    pick_type: pick.pick_type,
    pick_label: pick.pick_label,
    pick_value: pick.pick_value
   }));

   const { error: picksInsertError } = await supabase
    .from("ai_ticket_picks")
    .insert(pickRows);

   if (picksInsertError) throw picksInsertError;

   return {
    created: true,
    already_exists: false,
    ticket_id: ticketInsert.id,
    saved_picks: finalPicks.length,
    candidate_count: candidates.length,
    picks: finalPicks.map((pick) => ({
     match_id: pick.match_id,
     label: pick.pick_label,
     value: pick.pick_value,
     confidence: pick.confidence
    }))
   };
  }

  async function refreshAiTicketResults() {
   // az elmúlt 3 nap szelvényeit zárjuk le (így a logikai nap váltása után is lezárul a késői meccs)
   const sinceDay = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

   const { data: tickets, error: ticketsError } = await supabase
    .from("ai_tickets")
    .select("*")
    .gte("ticket_day", sinceDay);

   if (ticketsError) throw ticketsError;
   if (!tickets || tickets.length === 0) return;

   const { data: allPicks, error: picksError } = await supabase
    .from("ai_ticket_picks")
    .select("*")
    .in("ticket_id", tickets.map((ticket) => ticket.id));

   if (picksError) throw picksError;

   const picks = allPicks || [];
   if (picks.length === 0) return;

   const matchIds = Array.from(new Set(picks.map((pick) => pick.match_id)));

   const { data: pickMatches, error: pickMatchesError } = await supabase
    .from("matches")
    .select("match_id, status, full_time_home, full_time_away")
    .in("match_id", matchIds);

   if (pickMatchesError) throw pickMatchesError;

   const matchById = new Map((pickMatches || []).map((m) => [m.match_id, m]));
   const VOID = ["POSTPONED", "CANCELLED", "SUSPENDED"];

   for (const pick of picks) {
    const match = matchById.get(pick.match_id);
    if (!match) continue;
    if ((match.status || "").toUpperCase() !== "FINISHED") continue;

    const home = Number(match.full_time_home);
    const away = Number(match.full_time_away);

    if (Number.isNaN(home) || Number.isNaN(away)) continue;

    let isHit = false;

    if (pick.pick_type === "HOME_WIN") isHit = home > away;
    if (pick.pick_type === "AWAY_WIN") isHit = away > home;
    if (pick.pick_type === "DRAW") isHit = home === away;
    if (pick.pick_type === "OVER25") isHit = home + away >= 3;
    if (pick.pick_type === "BTTS_YES") isHit = home > 0 && away > 0;

    if (pick.is_hit === isHit) continue;

    const { error: updatePickError } = await supabase
     .from("ai_ticket_picks")
     .update({ is_hit: isHit })
     .eq("id", pick.id);

    if (updatePickError) throw updatePickError;
    pick.is_hit = isHit;
   }

   for (const ticket of tickets) {
    const ticketPicks = picks.filter((pick) => pick.ticket_id === ticket.id);
    if (ticketPicks.length === 0) continue;

    // a halasztott / törölt meccsek tippjei nem számítanak bele a szelvénybe
    const activePicks = ticketPicks.filter((pick) => {
     const match = matchById.get(pick.match_id);
     return !(match && VOID.includes((match.status || "").toUpperCase()));
    });

    const hits = activePicks.filter((pick) => pick.is_hit === true).length;
    const allSettled = activePicks.length > 0 && activePicks.every((pick) => pick.is_hit !== null);
    const isFullHit = allSettled && hits === activePicks.length;
    const totalPicks = activePicks.length;

    if (
     ticket.hits === hits &&
     ticket.is_full_hit === isFullHit &&
     ticket.total_picks === totalPicks
    ) {
     continue;
    }

    const { error: updateTicketError } = await supabase
     .from("ai_tickets")
     .update({ hits, is_full_hit: isFullHit, total_picks: totalPicks })
     .eq("id", ticket.id);

    if (updateTicketError) throw updateTicketError;
   }
  }

  const { data: matches, error: matchesError } = await supabase
   .from("matches")
   .select("*")
   .gte("match_date", startOfDay)
   .lte("match_date", endOfDay)
   .order("match_date", { ascending: true });

  if (matchesError) throw matchesError;

  const { data: formRows, error: formError } = await supabase
   .from("team_form_cache")
   .select("*")
   .eq("season", season);

  if (formError) throw formError;

  const { data: existingPredictions, error: existingPredictionsError } = await supabase
   .from("predictions_history")
   .select("*")
   .gte("match_date", startOfDay)
   .lte("match_date", endOfDay);

  if (existingPredictionsError) throw existingPredictionsError;

  const existingPredictionMap = new Map();
  for (const row of existingPredictions || []) {
   existingPredictionMap.set(row.match_id, row);
  }

  const formMap = new Map();
  for (const row of formRows || []) {
   formMap.set(row.team_id, row);
  }

  const nowMs = Date.now();
  const nowIso = new Date().toISOString();

  const rowsToInsert = [];
  const rowsToUpdateUnlocked = [];
  const rowsToUpdateLocked = [];
  const rowsToPatch1X2 = [];

  let skippedLate = 0;
  let skippedUnchanged = 0;

  const LOCKED_STATUSES = ["LIVE", "IN_PLAY", "PAUSED", "FINISHED"];

  function sameValue(a, b) {
   if (a === "") a = null;
   if (b === "") b = null;

   if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
   }

   if (typeof a !== "object" && typeof b !== "object") {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb) && a !== "" && b !== "") {
     return na === nb;
    }
    return a === b;
   }

   return JSON.stringify(a) === JSON.stringify(b);
  }

  function changedKeys(existing, next, keys) {
   return keys.filter((key) => !sameValue(existing[key], next[key]));
  }

  async function runInChunks(items, size, worker) {
   for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(worker));
   }
  }

  const LOCKED_KEYS = [
   "status", "live_home", "live_away", "half_time_home", "half_time_away", "minute",
   "home_form", "away_form", "actual_home_goals", "actual_away_goals",
   "exact_hit", "over25_hit", "btts_hit", "winner_hit", "ht_over05_hit"
  ];

  const UNLOCKED_KEYS = [
   "match_date", "competition_code", "competition_name", "competition_emblem", "status",
   "home_team_name", "away_team_name", "home_team_crest", "away_team_crest",
   "home_form", "away_form", "live_home", "live_away", "half_time_home", "half_time_away", "minute",
   "predicted_score", "predicted_home_goals", "predicted_away_goals", "predicted_total_goals",
   "predicted_ht_goals", "predicted_ht_over05_probability", "final_ht_over05_tip",
   "predicted_over25_probability", "predicted_btts_probability",
   "predicted_home_win_probability", "predicted_draw_probability", "predicted_away_win_probability",
   "predicted_1x2_pick", "final_over25_tip", "final_btts_tip",
   "used_home_advantage", "used_over25_threshold", "used_btts_threshold", "explanation"
  ];

  for (const match of matches || []) {
   const existingPrediction = existingPredictionMap.get(match.match_id);

   const statusUpper = (match.status || "").toUpperCase();
   const isFinished = statusUpper === "FINISHED";
   const kickedOff = new Date(match.match_date).getTime() <= nowMs;
   const isLocked = LOCKED_STATUSES.includes(statusUpper) || kickedOff;

   // Kezdés után nem készítünk új predikciót: az utólagos tipp torzítaná a statisztikát és a tanítást.
   if (!existingPrediction && isLocked) {
    skippedLate += 1;
    continue;
   }

   const homeForm = formMap.get(match.home_team_id);
   const awayForm = formMap.get(match.away_team_id);

   // ---------- ZÁROLT (elkezdődött / lejátszott) meccs: csak az állás és a találatok frissülnek ----------
   if (existingPrediction && isLocked) {
    const homeLast5Form = homeForm ? safeFormArray(homeForm.last_5_form) : existingPrediction.home_form;
    const awayLast5Form = awayForm ? safeFormArray(awayForm.last_5_form) : existingPrediction.away_form;

    let exact_hit = null;
    let over25_hit = null;
    let btts_hit = null;
    let winner_hit = null;
    let ht_over05_hit = null;

    if (isFinished) {
     const hg = match.full_time_home ?? 0;
     const ag = match.full_time_away ?? 0;
     const actualScore = `${hg}-${ag}`;
     const actualTotal = hg + ag;
     const actualBtts = hg > 0 && ag > 0;

     let actual1x2 = "DRAW";
     if (hg > ag) actual1x2 = "HOME";
     else if (hg < ag) actual1x2 = "AWAY";

     exact_hit = existingPrediction.predicted_score === actualScore;
     over25_hit = (existingPrediction.final_over25_tip === "2,5 FELETT") === (actualTotal > 2.5);
     btts_hit = (existingPrediction.final_btts_tip === "IGEN") === actualBtts;
     winner_hit =
      existingPrediction.predicted_1x2_pick != null
       ? existingPrediction.predicted_1x2_pick === actual1x2
       : null;

     if (
      match.half_time_home != null &&
      match.half_time_away != null &&
      existingPrediction.final_ht_over05_tip
     ) {
      const actualHtTotal = match.half_time_home + match.half_time_away;
      ht_over05_hit =
       (existingPrediction.final_ht_over05_tip === "0,5 FELETT") === (actualHtTotal > 0);
     }
    }

    // Az 1. félidős tipp (final_ht_over05_tip) itt már NEM íródik felül, így a találat utólag sem változhat.
    const nextLocked = {
     status: match.status,
     live_home: match.live_home ?? null,
     live_away: match.live_away ?? null,
     half_time_home: match.half_time_home ?? null,
     half_time_away: match.half_time_away ?? null,
     minute: match.minute ?? null,
     home_form: homeLast5Form,
     away_form: awayLast5Form,
     actual_home_goals: isFinished ? match.full_time_home : null,
     actual_away_goals: isFinished ? match.full_time_away : null,
     exact_hit,
     over25_hit,
     btts_hit,
     winner_hit,
     ht_over05_hit
    };

    const diffKeys = changedKeys(existingPrediction, nextLocked, LOCKED_KEYS);

    if (diffKeys.length > 0) {
     const patch = {};
     for (const key of diffKeys) patch[key] = nextLocked[key];
     rowsToUpdateLocked.push({ match_id: match.match_id, patch });
    } else {
     skippedUnchanged += 1;
    }

    const missing1X2 =
     existingPrediction.predicted_home_win_probability == null ||
     existingPrediction.predicted_draw_probability == null ||
     existingPrediction.predicted_away_win_probability == null ||
     existingPrediction.predicted_1x2_pick == null;

    if (missing1X2 && !liveOnly && homeForm && awayForm) {
     const prediction = predictMatch(match, homeForm, awayForm, settingsRow);

     rowsToPatch1X2.push({
      match_id: match.match_id,
      predicted_home_win_probability: prediction.predicted_home_win_probability,
      predicted_draw_probability: prediction.predicted_draw_probability,
      predicted_away_win_probability: prediction.predicted_away_win_probability,
      predicted_1x2_pick: prediction.predicted_1x2_pick,
      final_over25_tip: prediction.final_over25_tip,
      final_btts_tip: prediction.final_btts_tip,
      used_home_advantage: prediction.used_home_advantage,
      used_over25_threshold: prediction.used_over25_threshold,
      used_btts_threshold: prediction.used_btts_threshold,
      updated_at: nowIso
     });
    }

    continue;
   }

   // ---------- NEM ZÁROLT meccs: új predikció vagy frissítés kezdés előtt ----------
   if (liveOnly) continue;
   if (!homeForm || !awayForm) continue;

   const homeLast5Form = safeFormArray(homeForm.last_5_form);
   const awayLast5Form = safeFormArray(awayForm.last_5_form);

   const prediction = predictMatch(match, homeForm, awayForm, settingsRow);

   const predictionRow = {
    match_id: match.match_id,
    match_date: match.match_date,
    competition_code: match.competition_code,
    competition_name: match.competition_name,
    competition_emblem: match.competition_emblem || null,
    status: match.status,

    home_team_name: match.home_team_name,
    away_team_name: match.away_team_name,
    home_team_crest: match.home_team_crest || null,
    away_team_crest: match.away_team_crest || null,

    home_form: homeLast5Form,
    away_form: awayLast5Form,

    live_home: match.live_home ?? null,
    live_away: match.live_away ?? null,
    half_time_home: match.half_time_home ?? null,
    half_time_away: match.half_time_away ?? null,
    minute: match.minute ?? null,

    predicted_score: prediction.predicted_score,
    predicted_home_goals: prediction.predicted_home_goals,
    predicted_away_goals: prediction.predicted_away_goals,
    predicted_total_goals: prediction.predicted_total_goals,
    predicted_ht_goals: prediction.predicted_ht_goals,
    predicted_ht_over05_probability: prediction.predicted_ht_over05_probability,
    final_ht_over05_tip: prediction.final_ht_over05_tip,
    predicted_over25_probability: prediction.predicted_over25_probability,
    predicted_btts_probability: prediction.predicted_btts_probability,
    predicted_home_win_probability: prediction.predicted_home_win_probability,
    predicted_draw_probability: prediction.predicted_draw_probability,
    predicted_away_win_probability: prediction.predicted_away_win_probability,
    predicted_1x2_pick: prediction.predicted_1x2_pick,
    final_over25_tip: prediction.final_over25_tip,
    final_btts_tip: prediction.final_btts_tip,
    used_home_advantage: prediction.used_home_advantage,
    used_over25_threshold: prediction.used_over25_threshold,
    used_btts_threshold: prediction.used_btts_threshold,
    explanation: prediction.explanation,

    actual_home_goals: null,
    actual_away_goals: null,
    exact_hit: null,
    over25_hit: null,
    btts_hit: null,
    winner_hit: null,
    ht_over05_hit: null,

    updated_at: nowIso
   };

   if (existingPrediction) {
    const diffKeys = changedKeys(existingPrediction, predictionRow, UNLOCKED_KEYS);

    if (diffKeys.length > 0) {
     const patch = {};
     for (const key of diffKeys) patch[key] = predictionRow[key];
     patch.updated_at = nowIso;
     rowsToUpdateUnlocked.push({ match_id: match.match_id, patch });
    } else {
     skippedUnchanged += 1;
    }
   } else {
    rowsToInsert.push(predictionRow);
   }
  }

  if (rowsToInsert.length > 0) {
   const { error: insertError } = await supabase
    .from("predictions_history")
    .upsert(rowsToInsert, { onConflict: "match_id" });

   if (insertError) throw insertError;
  }

  await runInChunks(rowsToPatch1X2, 8, async (row) => {
   const { match_id, ...patch } = row;

   const { error: patchError } = await supabase
    .from("predictions_history")
    .update(patch)
    .eq("match_id", match_id);

   if (patchError) throw patchError;
  });

  await runInChunks(rowsToUpdateLocked, 8, async (row) => {
   const { error: updateError } = await supabase
    .from("predictions_history")
    .update({ ...row.patch, updated_at: nowIso })
    .eq("match_id", row.match_id);

   if (updateError) throw updateError;
  });

  await runInChunks(rowsToUpdateUnlocked, 8, async (row) => {
   const { error: updateError } = await supabase
    .from("predictions_history")
    .update(row.patch)
    .eq("match_id", row.match_id);

   if (updateError) throw updateError;
  });

  const finishedUpdated = rowsToUpdateLocked.some(
   (row) => (row.patch.status || "").toUpperCase() === "FINISHED" || row.patch.winner_hit != null
  );

  let aiTicket = null;

  if (!liveOnly) {
   aiTicket = await saveAiTicketIfMissing();
  }

  if (!liveOnly || finishedUpdated) {
   await refreshAiTicketResults();
  }

  return {
   statusCode: 200,
   headers: { "content-type": "application/json", "cache-control": "no-store" },
   body: JSON.stringify({
    ok: true,
    mode: liveOnly ? "live" : "full",
    inserted: rowsToInsert.length,
    updated_locked: rowsToUpdateLocked.length,
    updated_unlocked: rowsToUpdateUnlocked.length,
    patched_1x2_locked: rowsToPatch1X2.length,
    skipped_unchanged: skippedUnchanged,
    skipped_late: skippedLate,
    match_day: matchDay,
    ai_ticket: aiTicket
   })
  };
 } catch (error) {
  return {
   statusCode: 500,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({
    error: error.message || "Ismeretlen hiba"
   })
  };
 }
};
