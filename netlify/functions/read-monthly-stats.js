const { createClient } = require("@supabase/supabase-js");

const PAGE_SIZE = 1000;

function pct(hit, total) {
 if (!total) return 0;
 return Number(((hit / total) * 100).toFixed(1));
}

function monthKeyFromDate(value) {
 const date = new Date(value);
 if (Number.isNaN(date.getTime())) return null;

 return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(monthKey) {
 const [year, month] = monthKey.split("-").map(Number);
 const date = new Date(Date.UTC(year, month - 1, 1));

 return new Intl.DateTimeFormat("hu-HU", {
  year: "numeric",
  month: "long",
  timeZone: "UTC"
 }).format(date);
}

function monthRange(monthKey) {
 const [year, month] = monthKey.split("-").map(Number);
 return {
  startIso: new Date(Date.UTC(year, month - 1, 1)).toISOString(),
  endIso: new Date(Date.UTC(year, month, 1)).toISOString(),
  startDay: `${monthKey}-01`,
  endDay: new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10)
 };
}

function response(statusCode, body, { cache = false, varyQuery = false } = {}) {
 const headers = { "content-type": "application/json" };

 if (cache) {
  headers["cache-control"] = "public, max-age=0, must-revalidate";
  headers["netlify-cdn-cache-control"] = "public, max-age=300, stale-while-revalidate=600";
  if (varyQuery) headers["netlify-vary"] = "query=month";
 } else {
  headers["cache-control"] = "no-store";
 }

 return { statusCode, headers, body: JSON.stringify(body) };
}

// A Supabase/PostgREST alapból max. 1000 sort ad vissza, ezért oldalanként lapozunk.
async function fetchAll(buildQuery) {
 const rows = [];

 for (let from = 0; ; from += PAGE_SIZE) {
  const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
  if (error) throw error;

  rows.push(...(data || []));
  if (!data || data.length < PAGE_SIZE) break;
 }

 return rows;
}

function buildDailyPredictions(predictions) {
 const grouped = {};

 for (const row of predictions) {
  const day = String(row.match_date || "").slice(0, 10);

  if (!grouped[day]) {
   grouped[day] = {
    day,
    total: 0,
    exact_hits: 0,
    winner_hits: 0,
    over25_hits: 0,
    btts_hits: 0,
    matches: []
   };
  }

  grouped[day].total += 1;

  if (row.exact_hit === true) grouped[day].exact_hits += 1;
  if (row.winner_hit === true) grouped[day].winner_hits += 1;
  if (row.over25_hit === true) grouped[day].over25_hits += 1;
  if (row.btts_hit === true) grouped[day].btts_hits += 1;

  grouped[day].matches.push({
   match_date: row.match_date,
   competition_code: row.competition_code,
   home_team_name: row.home_team_name,
   away_team_name: row.away_team_name,
   predicted_score: row.predicted_score,
   actual_score: `${row.actual_home_goals ?? 0}-${row.actual_away_goals ?? 0}`,
   exact_hit: row.exact_hit,
   winner_hit: row.winner_hit,
   over25_hit: row.over25_hit,
   btts_hit: row.btts_hit
  });
 }

 return Object.values(grouped)
  .map((day) => ({
   ...day,
   exact_rate: pct(day.exact_hits, day.total),
   winner_rate: pct(day.winner_hits, day.total),
   over25_rate: pct(day.over25_hits, day.total),
   btts_rate: pct(day.btts_hits, day.total),
   matches: day.matches.sort((a, b) =>
    String(a.match_date).localeCompare(String(b.match_date))
   )
  }))
  .sort((a, b) => String(b.day).localeCompare(String(a.day)));
}

exports.handler = async function (event) {
 try {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
   return response(500, { error: "Hiányzó SUPABASE_URL vagy SUPABASE_SERVICE_ROLE_KEY" });
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  const requestedMonth = event?.queryStringParameters?.month || "";

  if (requestedMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth)) {
   return response(400, { error: "Hibás month paraméter (várt formátum: ÉÉÉÉ-HH)." });
  }

  // ====================== RÉSZLETEK EGY HÓNAPRA (?month=2026-11) ======================
  if (requestedMonth) {
   const { startIso, endIso, startDay, endDay } = monthRange(requestedMonth);

   const predictionRows = await fetchAll(() =>
    supabase
     .from("predictions_history")
     .select(
      "match_id, match_date, competition_code, home_team_name, away_team_name, predicted_score, actual_home_goals, actual_away_goals, exact_hit, winner_hit, over25_hit, btts_hit"
     )
     .gte("match_date", startIso)
     .lt("match_date", endIso)
     .eq("status", "FINISHED")
     .not("actual_home_goals", "is", null)
     .not("actual_away_goals", "is", null)
     .order("match_date", { ascending: false })
   );

   const { data: ticketRows, error: ticketsError } = await supabase
    .from("ai_tickets")
    .select("*")
    .gte("ticket_day", startDay)
    .lt("ticket_day", endDay)
    .order("ticket_day", { ascending: false });

   if (ticketsError) throw ticketsError;

   const ticketIds = (ticketRows || []).map((ticket) => ticket.id);
   let pickRows = [];

   if (ticketIds.length > 0) {
    const { data: picks, error: picksError } = await supabase
     .from("ai_ticket_picks")
     .select("*")
     .in("ticket_id", ticketIds);

    if (picksError) throw picksError;
    pickRows = picks || [];
   }

   const picksByTicketId = new Map();
   for (const pick of pickRows) {
    if (!picksByTicketId.has(pick.ticket_id)) picksByTicketId.set(pick.ticket_id, []);
    picksByTicketId.get(pick.ticket_id).push(pick);
   }

   const dailyTickets = (ticketRows || []).map((ticket) => {
    const picks = picksByTicketId.get(ticket.id) || [];
    const settled = picks.filter((pick) => pick.is_hit !== null).length;
    const hits = picks.filter((pick) => pick.is_hit === true).length;

    return {
     id: ticket.id,
     ticket_day: ticket.ticket_day,
     title: ticket.title,
     total_picks: ticket.total_picks ?? picks.length,
     settled_picks: settled,
     hits,
     is_full_hit: ticket.is_full_hit === true,
     hit_rate: pct(hits, settled),
     picks: picks
      .map((pick) => ({
       home_team_name: pick.home_team_name,
       away_team_name: pick.away_team_name,
       pick_label: pick.pick_label,
       pick_value: pick.pick_value,
       is_hit: pick.is_hit
      }))
      .sort((a, b) => Number(b.pick_value || 0) - Number(a.pick_value || 0))
    };
   });

   return response(
    200,
    {
     ok: true,
     month: requestedMonth,
     daily_tickets: dailyTickets,
     daily_predictions: buildDailyPredictions(predictionRows)
    },
    { cache: true, varyQuery: true }
   );
  }

  // ====================== ÖSSZEGZÉS MINDEN HÓNAPRA (részletek nélkül) ======================
  const predictionRows = await fetchAll(() =>
   supabase
    .from("predictions_history")
    .select("match_date, exact_hit, winner_hit, over25_hit, btts_hit")
    .eq("status", "FINISHED")
    .not("actual_home_goals", "is", null)
    .not("actual_away_goals", "is", null)
    .order("match_date", { ascending: true })
  );

  const { data: ticketRows, error: ticketsError } = await supabase
   .from("ai_tickets")
   .select("id, ticket_day, is_full_hit")
   .order("ticket_day", { ascending: true });

  if (ticketsError) throw ticketsError;

  const ticketMonthById = new Map();
  for (const ticket of ticketRows || []) {
   ticketMonthById.set(ticket.id, String(ticket.ticket_day || "").slice(0, 7));
  }

  const pickRows = await fetchAll(() =>
   supabase
    .from("ai_ticket_picks")
    .select("id, ticket_id, is_hit")
    .order("id", { ascending: true })
  );

  const months = new Map();

  function getMonth(key) {
   if (!key) return null;

   if (!months.has(key)) {
    months.set(key, {
     month: key,
     label: monthLabel(key),
     total: 0,
     exact_hits: 0,
     winner_hits: 0,
     over25_hits: 0,
     btts_hits: 0,
     ticket_days: 0,
     full_hit_tickets: 0,
     total_picks: 0,
     settled_picks: 0,
     hit_picks: 0
    });
   }

   return months.get(key);
  }

  for (const row of predictionRows) {
   const month = getMonth(monthKeyFromDate(row.match_date));
   if (!month) continue;

   month.total += 1;
   if (row.exact_hit === true) month.exact_hits += 1;
   if (row.winner_hit === true) month.winner_hits += 1;
   if (row.over25_hit === true) month.over25_hits += 1;
   if (row.btts_hit === true) month.btts_hits += 1;
  }

  for (const ticket of ticketRows || []) {
   const month = getMonth(String(ticket.ticket_day || "").slice(0, 7));
   if (!month) continue;

   month.ticket_days += 1;
   if (ticket.is_full_hit === true) month.full_hit_tickets += 1;
  }

  for (const pick of pickRows) {
   const month = getMonth(ticketMonthById.get(pick.ticket_id));
   if (!month) continue;

   month.total_picks += 1;
   if (pick.is_hit !== null) month.settled_picks += 1;
   if (pick.is_hit === true) month.hit_picks += 1;
  }

  const result = Array.from(months.values())
   .sort((a, b) => b.month.localeCompare(a.month))
   .map((m) => ({
    month: m.month,
    label: m.label,
    prediction_stats: {
     total: m.total,
     exact_hits: m.exact_hits,
     winner_hits: m.winner_hits,
     over25_hits: m.over25_hits,
     btts_hits: m.btts_hits,
     exact_rate: pct(m.exact_hits, m.total),
     winner_rate: pct(m.winner_hits, m.total),
     over25_rate: pct(m.over25_hits, m.total),
     btts_rate: pct(m.btts_hits, m.total)
    },
    ticket_stats: {
     ticket_days: m.ticket_days,
     total_picks: m.total_picks,
     settled_picks: m.settled_picks,
     hit_picks: m.hit_picks,
     full_hit_tickets: m.full_hit_tickets,
     pick_hit_rate: pct(m.hit_picks, m.settled_picks)
    },
    // a részletek hónaponként, igény szerint töltődnek (?month=ÉÉÉÉ-HH)
    daily_tickets: [],
    daily_predictions: [],
    details_loaded: false
   }))
   .filter((m) => m.prediction_stats.total > 0 || m.ticket_stats.total_picks > 0 || m.ticket_stats.ticket_days > 0);

  return response(200, { ok: true, months: result }, { cache: true, varyQuery: true });
 } catch (error) {
  return response(500, { error: error.message || "Ismeretlen hiba" });
 }
};
