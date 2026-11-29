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

 try {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const footballToken = process.env.FOOTBALL_DATA_API_KEY;

  if (!supabaseUrl || !supabaseKey || !footballToken) {
   return {
    statusCode: 500,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: "Hiányzó API kulcsok" })
   };
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const API_BASE = "https://api.football-data.org/v4";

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

  const LEAGUE_STRENGTH = {
   CL: 1.0, PL: 1.0, PD: 0.97, BL1: 0.96, SA: 0.95, FL1: 0.93, DED: 0.89, WC: 1.0, OTHERS: 0.9
  };

  function getLeagueStrength(code) {
   return LEAGUE_STRENGTH[code] ?? LEAGUE_STRENGTH.OTHERS;
  }

  function normalizeFormArray(value) {
   if (!Array.isArray(value)) return [];
   return value.map((x) => String(x || "").toUpperCase()).filter((x) => ["GY", "D", "V"].includes(x)).slice(0, 5);
  }

  async function fetchJson(url, options = {}) {
   const response = await fetch(url, options);
   if (!response.ok) {
    const text = await response.text();
    throw new Error(`${response.status} ${text}`);
   }
   return await response.json();
  }

  const { data: todayMatches, error: matchesError } = await supabase
   .from("matches")
   .select("match_date,status,home_team_id,home_team_name,away_team_id,away_team_name")
   .gte("match_date", startOfDay)
   .lte("match_date", endOfDay)
   .order("match_date", { ascending: true });

  if (matchesError) throw matchesError;

  const teamsMap = new Map();

  for (const match of todayMatches || []) {
   if (match.home_team_id) {
    teamsMap.set(match.home_team_id, { team_id: match.home_team_id, team_name: match.home_team_name });
   }
   if (match.away_team_id) {
    teamsMap.set(match.away_team_id, { team_id: match.away_team_id, team_name: match.away_team_name });
   }
  }

  const teams = Array.from(teamsMap.values());

  if (teams.length === 0) {
   return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: true, total_today_teams: 0, match_day: matchDay })
   };
  }

  // Melyik csapatnál van szükség friss lekérésre?
  //  - nincs még cache sor            -> azonnal
  //  - azóta lejátszott meccset (matches tábla) és a cache már 3+ órás -> frissítés
  //  - kevesebb mint 5 formaeredmény  -> 6 óránként újrapróbáljuk
  //  - a cache 10 napnál régebbi      -> biztonsági frissítés
  // Ha nincs ilyen, NEM hívunk API-t (a régi kód csak átmásolta a régi sort és soha nem frissített).
  const { data: seasonCacheRows, error: cacheError } = await supabase
   .from("team_form_cache")
   .select("team_id, last_5_form, last_finished_match_date, updated_at")
   .eq("season", season)
   .in("team_id", teams.map((team) => team.team_id));

  if (cacheError) throw cacheError;

  const cacheByTeam = new Map();
  for (const row of seasonCacheRows || []) {
   cacheByTeam.set(row.team_id, row);
  }

  const sinceIso = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000).toISOString();

  const { data: playedRows, error: playedError } = await supabase
   .from("matches")
   .select("match_date, home_team_id, away_team_id")
   .eq("status", "FINISHED")
   .gte("match_date", sinceIso);

  if (playedError) throw playedError;

  const lastPlayedByTeam = new Map();
  for (const row of playedRows || []) {
   const time = new Date(row.match_date).getTime();
   for (const id of [row.home_team_id, row.away_team_id]) {
    if (!id) continue;
    if (!lastPlayedByTeam.has(id) || lastPlayedByTeam.get(id) < time) {
     lastPlayedByTeam.set(id, time);
    }
   }
  }

  const HOUR_MS = 60 * 60 * 1000;
  const nowMs = Date.now();
  const fetchQueue = [];
  let upToDateCount = 0;

  for (const team of teams) {
   const cache = cacheByTeam.get(team.team_id);

   if (!cache) {
    fetchQueue.push({ team, priority: 0 });
    continue;
   }

   const form = normalizeFormArray(cache.last_5_form);
   const updatedAt = cache.updated_at ? new Date(cache.updated_at).getTime() : 0;
   const cachedLastMatch = cache.last_finished_match_date
    ? new Date(cache.last_finished_match_date).getTime()
    : 0;
   const age = nowMs - updatedAt;

   const playedAfterCache = (lastPlayedByTeam.get(team.team_id) || 0) > cachedLastMatch;

   if (playedAfterCache && age > 3 * HOUR_MS) {
    fetchQueue.push({ team, priority: 1 });
   } else if (form.length < 5 && age > 6 * HOUR_MS) {
    fetchQueue.push({ team, priority: 2 });
   } else if (age > 10 * 24 * HOUR_MS) {
    fetchQueue.push({ team, priority: 2 });
   } else {
    upToDateCount += 1;
   }
  }

  // stabil rendezés: először a hiányzók, utána a frissítendők (a kezdési sorrend megmarad)
  const teamsToFetch = fetchQueue
   .map((item, index) => ({ ...item, index }))
   .sort((a, b) => a.priority - b.priority || a.index - b.index)
   .map((item) => item.team);

  const requestedBatch = Number(event?.queryStringParameters?.batch);
  const batchSize = Number.isFinite(requestedBatch) && requestedBatch > 0
   ? Math.min(Math.floor(requestedBatch), 6)
   : 4;

  const batch = teamsToFetch.slice(0, batchSize);

  let rateLimited = false;

  async function getRecentFinishedMatches(team) {
   try {
    const today = new Date();
    const past = new Date();
    past.setDate(past.getDate() - 150);

    const dateTo = today.toISOString().split("T")[0];
    const dateFrom = past.toISOString().split("T")[0];

    const url = `${API_BASE}/teams/${team.team_id}/matches?status=FINISHED&dateFrom=${dateFrom}&dateTo=${dateTo}&limit=40`;

    const response = await fetch(url, {
     headers: { "X-Auth-Token": footballToken }
    });

    if (response.status === 429) {
     rateLimited = true;
     console.warn(`API rate limit [${team.team_name}], a következő futásnál folytatjuk.`);
     return null;
    }

    if (!response.ok) {
     console.error(`API hiba [${team.team_name}]: HTTP ${response.status}`);
     return null;
    }

    const data = await response.json();
    return data.matches || [];
   } catch (e) {
    console.error("Hiba a következőnél:", team.team_name, e.message);
    return null;
   }
  }

  function weightedAverage(values, fallback = 0) {
   if (!values.length) return fallback;
   let weightedSum = 0;
   let totalWeight = 0;
   for (let i = 0; i < values.length; i += 1) {
    const weight = values.length - i;
    weightedSum += values[i] * weight;
    totalWeight += weight;
   }
   return Number((weightedSum / totalWeight).toFixed(2));
  }

  function weightedRate(values, fallback = 0) {
   if (!values.length) return fallback;
   let weightedSum = 0;
   let totalWeight = 0;
   for (let i = 0; i < values.length; i += 1) {
    const weight = values.length - i;
    weightedSum += values[i] * weight;
    totalWeight += weight;
   }
   return Number((((weightedSum / totalWeight) || 0) * 100).toFixed(2));
  }

  function buildTeamFormRow(team, matches) {
   const ALLOWED_COMPETITIONS = ["PL", "PD", "BL1", "SA", "FL1", "CL"];
   const currentSeasonStartDate = new Date(`${season}-07-01T00:00:00.000Z`).getTime();

   // 1. Az összes bejövő meccset szigorúan csökkenő sorrendbe rendezzük (a legfrissebb az első indexen)
   const rawMatches = [...(matches || [])].sort(
    (a, b) => new Date(b.utcDate).getTime() - new Date(a.utcDate).getTime()
   );

   // 2. Csak az engedélyezett ligák meccseit tartjuk meg
   const validMatches = rawMatches.filter((m) => {
    const compCode = m.competition?.code;
    return ALLOWED_COMPETITIONS.includes(compCode);
   });

   // 3. Szezon szerinti bontás
   const currentSeasonMatches = validMatches.filter(
    (m) => new Date(m.utcDate).getTime() >= currentSeasonStartDate
   );
   const olderMatches = validMatches.filter(
    (m) => new Date(m.utcDate).getTime() < currentSeasonStartDate
   );

   // 4. Ha az aktuális szezonból még nincs 5 meccs, a tavalyi szezon legvégéről pótoljuk
   let formSourceMatches = [...currentSeasonMatches];
   if (formSourceMatches.length < 5) {
    const needed = 5 - formSourceMatches.length;
    formSourceMatches = formSourceMatches.concat(olderMatches.slice(0, needed));
   }

   const homeMatches = validMatches.filter((m) => m.homeTeam?.id === team.team_id).slice(0, 10);
   const awayMatches = validMatches.filter((m) => m.awayTeam?.id === team.team_id).slice(0, 10);
   const last10AllMatches = validMatches.slice(0, 10);
   const recentAllMatches = formSourceMatches.slice(0, 5);

   function mapFormResult(match) {
    const isHome = match.homeTeam?.id === team.team_id;
    const isAway = match.awayTeam?.id === team.team_id;
    if (!isHome && !isAway) return null;
    const goalsFor = isHome ? match.score?.fullTime?.home : match.score?.fullTime?.away;
    const goalsAgainst = isHome ? match.score?.fullTime?.away : match.score?.fullTime?.home;
    if (goalsFor == null || goalsAgainst == null) return null;
    if (goalsFor > goalsAgainst) return "GY";
    if (goalsFor === goalsAgainst) return "D";
    return "V";
   }

   const last5Form = recentAllMatches.map(mapFormResult).filter(Boolean).slice(0, 5);

   function mapStats(matchList, isHome) {
    return matchList.map((m) => {
     const goalsFor = isHome ? (m.score?.fullTime?.home ?? 0) : (m.score?.fullTime?.away ?? 0);
     const goalsAgainst = isHome ? (m.score?.fullTime?.away ?? 0) : (m.score?.fullTime?.home ?? 0);
     const competitionCode = m.competition?.code || "OTHERS";
     const leagueStrength = getLeagueStrength(competitionCode);
     return {
      goalsFor, goalsAgainst,
      over25: goalsFor + goalsAgainst >= 3 ? 1 : 0,
      btts: goalsFor > 0 && goalsAgainst > 0 ? 1 : 0,
      win: goalsFor > goalsAgainst ? 1 : 0,
      draw: goalsFor === goalsAgainst ? 1 : 0,
      loss: goalsFor < goalsAgainst ? 1 : 0,
      leagueStrength
     };
    });
   }

   function mapAllStats(matchList) {
    return matchList.map((m) => {
     const isHome = m.homeTeam?.id === team.team_id;
     const goalsFor = isHome ? (m.score?.fullTime?.home ?? 0) : (m.score?.fullTime?.away ?? 0);
     const goalsAgainst = isHome ? (m.score?.fullTime?.away ?? 0) : (m.score?.fullTime?.home ?? 0);
     return {
      goalsFor, goalsAgainst,
      over25: goalsFor + goalsAgainst >= 3 ? 1 : 0,
      btts: goalsFor > 0 && goalsAgainst > 0 ? 1 : 0,
      win: goalsFor > goalsAgainst ? 1 : 0,
      draw: goalsFor === goalsAgainst ? 1 : 0,
      loss: goalsFor < goalsAgainst ? 1 : 0
     };
    });
   }

   // --- Félidei statisztikák az utolsó 10 meccsből ---
   const htStats = last10AllMatches.map((m) => {
    const isHome = m.homeTeam?.id === team.team_id;
    const htHome = m.score?.halfTime?.home;
    const htAway = m.score?.halfTime?.away;

    if (htHome == null || htAway == null) return null;

    const htGoalsFor = isHome ? htHome : htAway;
    const htGoalsAgainst = isHome ? htAway : htHome;

    return {
     htGoalsFor,
     htGoalsAgainst,
     htOver05: (htGoalsFor + htGoalsAgainst) > 0 ? 1 : 0
    };
   }).filter(Boolean);

   const last10_ht_goals_for = htStats.length > 0 ? weightedAverage(htStats.map((x) => x.htGoalsFor), 0.5) : null;
   const last10_ht_goals_against = htStats.length > 0 ? weightedAverage(htStats.map((x) => x.htGoalsAgainst), 0.5) : null;
   const last10_ht_over05_rate = htStats.length > 0 ? weightedRate(htStats.map((x) => x.htOver05), 0) : null;

   const homeStats = mapStats(homeMatches, true);
   const awayStats = mapStats(awayMatches, false);
   const last10Stats = mapAllStats(last10AllMatches);
   const recentAllStats = mapAllStats(recentAllMatches);
   const combinedStats = [...homeStats, ...awayStats];

   const avgLeagueStrength = weightedAverage(combinedStats.map((x) => x.leagueStrength ?? 0.9), 0.9);
   const lastFinishedMatchDate = validMatches.length > 0 ? validMatches[0].utcDate : null;

   return {
    match_day: matchDay,
    season,
    team_id: team.team_id,
    team_name: team.team_name,
    last_5_count: last5Form.length,
    last_5_form: last5Form,
    last10_ht_goals_for,
    last10_ht_goals_against,
    last10_ht_over05_rate,
    home_last_10_count: homeMatches.length,
    away_last_10_count: awayMatches.length,
    last10_avg_goals_for: weightedAverage(last10Stats.map((x) => x.goalsFor), 1.3),
    last10_avg_goals_against: weightedAverage(last10Stats.map((x) => x.goalsAgainst), 1.2),
    last10_over25_rate: weightedRate(last10Stats.map((x) => x.over25), 0),
    last10_btts_rate: weightedRate(last10Stats.map((x) => x.btts), 0),
    avg_goals_for: weightedAverage(combinedStats.map((x) => x.goalsFor), 1.2),
    avg_goals_against: weightedAverage(combinedStats.map((x) => x.goalsAgainst), 1.2),
    avg_goals_for_home: weightedAverage(homeStats.map((x) => x.goalsFor), 1.2),
    avg_goals_against_home: weightedAverage(homeStats.map((x) => x.goalsAgainst), 1.1),
    avg_goals_for_away: weightedAverage(awayStats.map((x) => x.goalsFor), 1.0),
    avg_goals_against_away: weightedAverage(awayStats.map((x) => x.goalsAgainst), 1.1),
    wins_last_5: recentAllStats.filter((x) => x.win).length,
    draws_last_5: recentAllStats.filter((x) => x.draw).length,
    losses_last_5: recentAllStats.filter((x) => x.loss).length,
    home_win_rate: weightedRate(homeStats.map((x) => x.win), 0),
    home_draw_rate: weightedRate(homeStats.map((x) => x.draw), 0),
    home_loss_rate: weightedRate(homeStats.map((x) => x.loss), 0),
    away_win_rate: weightedRate(awayStats.map((x) => x.win), 0),
    away_draw_rate: weightedRate(awayStats.map((x) => x.draw), 0),
    away_loss_rate: weightedRate(awayStats.map((x) => x.loss), 0),
    home_over25_rate: weightedRate(homeStats.map((x) => x.over25), 0),
    away_over25_rate: weightedRate(awayStats.map((x) => x.over25), 0),
    home_btts_rate: weightedRate(homeStats.map((x) => x.btts), 0),
    away_btts_rate: weightedRate(awayStats.map((x) => x.btts), 0),
    source_league_strength: avgLeagueStrength,
    last_finished_match_date: lastFinishedMatchDate,
    updated_at: new Date().toISOString()
   };
  }

  const fetchedRows = [];
  const fetchedTeams = [];

  for (const team of batch) {
   const recentMatches = await getRecentFinishedMatches(team);

   if (recentMatches === null) {
    console.warn(`Kihagyva (újrapróbálkozás a következő cron futáskor): ${team.team_name}`);
    if (rateLimited) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    continue;
   }

   const row = buildTeamFormRow(team, recentMatches);

   fetchedRows.push(row);
   fetchedTeams.push({
    team_id: team.team_id,
    team_name: team.team_name,
    fetched_matches: recentMatches.length,
    last_5_count: row.last_5_count,
    last_5_form: row.last_5_form,
    last10_ht_goals_for: row.last10_ht_goals_for,
    last10_ht_over05_rate: row.last10_ht_over05_rate
   });

   await new Promise((resolve) => setTimeout(resolve, 1800));
  }

  if (fetchedRows.length > 0) {
   const { error: upsertError } = await supabase.from("team_form_cache").upsert(fetchedRows, { onConflict: "season,team_id" });
   if (upsertError) throw upsertError;
  }

  return {
   statusCode: 200,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({
    ok: true,
    up_to_date: upToDateCount,
    rate_limited: rateLimited,
    fetched_new: fetchedRows.length,
    fetched_teams: fetchedTeams,
    remaining_to_fetch: Math.max(teamsToFetch.length - fetchedRows.length, 0),
    total_today_teams: teams.length,
    season,
    match_day: matchDay
   })
  };
 } catch (error) {
  return {
   statusCode: 500,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({ error: error.message || "Ismeretlen hiba" })
  };
 }
};
