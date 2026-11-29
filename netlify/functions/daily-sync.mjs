import { createClient } from "@supabase/supabase-js";

// A scheduled function legfeljebb ~30 mp-ig futhat, ezért időkeretet tartunk.
const TIME_BUDGET_MS = 24000;
const MINUTE_MS = 60 * 1000;

function getBudapestTimeParts() {
 const parts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Budapest",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23" // a hour12:false egyes környezetekben éjfélkor "24"-et ad
 }).formatToParts(new Date());

 const map = {};
 for (const part of parts) {
  map[part.type] = part.value;
 }

 return {
  hour: Number(map.hour || 0) % 24,
  minute: Number(map.minute || 0)
 };
}

// Logikai nap: UTC-6 óra eltolással, a nap vége a következő nap 06:00 UTC.
// Ugyanez a logika van a sync-matches / sync-predictions / sync-team-form fájlokban is.
function getLogicalDates(now = new Date()) {
 const logical = new Date(now.getTime() - 6 * 60 * MINUTE_MS);
 const ymd = (d) => d.toISOString().slice(0, 10);

 const todayStr = ymd(logical);
 const tomorrowStr = ymd(new Date(logical.getTime() + 24 * 60 * MINUTE_MS));

 return {
  todayStr,
  startOfDay: `${todayStr}T00:00:00.000Z`,
  endOfDay: `${tomorrowStr}T06:00:00.000Z`
 };
}

const LIVE_STATUSES = ["LIVE", "IN_PLAY", "PAUSED"];
const PENDING_STATUSES = ["TIMED", "SCHEDULED"];
const VOID_STATUSES = ["POSTPONED", "CANCELLED", "SUSPENDED"];

function analyze(rows, nowMs) {
 const LIVE_MAX_MS = 180 * MINUTE_MS;
 const DUE_AFTER_MS = 110 * MINUTE_MS;
 const DUE_MAX_MS = 6 * 60 * MINUTE_MS;

 let hasLive = false;
 let hasUpcoming = false;
 let hasDue = false;
 let finished = 0;
 const competitions = new Set();

 for (const row of rows) {
  const status = (row.status || "").toUpperCase();
  const kickoff = new Date(row.match_date).getTime();
  const sinceKickoff = nowMs - kickoff;

  if (row.competition_code) competitions.add(row.competition_code);

  if (status === "FINISHED") {
   finished += 1;
   continue;
  }

  if (VOID_STATUSES.includes(status)) continue;

  if (LIVE_STATUSES.includes(status)) hasLive = true;

  // az adatbázisban még TIMED, de a kezdés óta eltelt idő alapján már megy
  if (PENDING_STATUSES.includes(status)) {
   if (sinceKickoff < 0) hasUpcoming = true;
   else if (sinceKickoff < LIVE_MAX_MS) hasLive = true;
  }

  if (sinceKickoff >= DUE_AFTER_MS && sinceKickoff < DUE_MAX_MS) hasDue = true;
 }

 return {
  total: rows.length,
  hasLive,
  hasUpcoming,
  hasDue,
  finished,
  competitions: Array.from(competitions)
 };
}

export default async () => {
 const started = Date.now();
 const timeLeft = () => TIME_BUDGET_MS - (Date.now() - started);

 const baseUrl = process.env.URL || process.env.DEPLOY_PRIME_URL;
 const supabaseUrl = process.env.SUPABASE_URL;
 const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
 const internalToken = process.env.INTERNAL_TOKEN || "";

 if (!baseUrl) {
  throw new Error("Hiányzik a URL vagy DEPLOY_PRIME_URL env.");
 }

 if (!supabaseUrl || !supabaseKey) {
  throw new Error("Hiányzik a SUPABASE_URL vagy SUPABASE_SERVICE_ROLE_KEY env.");
 }

 const supabase = createClient(supabaseUrl, supabaseKey);

 async function callFunction(name, { query = "", estimateMs = 8000 } = {}) {
  if (timeLeft() < estimateMs) {
   console.warn(`${name} kihagyva: kevés a hátralévő idő`);
   return { ok: false, skipped: true, reason: "time_budget" };
  }

  const controller = new AbortController();
  const timer = setTimeout(
   () => controller.abort(),
   Math.max(3000, Math.min(timeLeft() - 500, 20000))
  );

  try {
   const response = await fetch(`${baseUrl}/.netlify/functions/${name}${query}`, {
    headers: { "x-internal-token": internalToken },
    signal: controller.signal
   });

   const text = await response.text();

   let json;
   try {
    json = JSON.parse(text);
   } catch {
    json = text;
   }

   if (!response.ok) {
    throw new Error(`${name} HTTP ${response.status}: ${String(text).slice(0, 300)}`);
   }

   console.log(`${name} OK`);
   return json;
  } catch (err) {
   console.error(`${name} FAIL`, err.message);
   return { ok: false, error: err.message };
  } finally {
   clearTimeout(timer);
  }
 }

 const { startOfDay, endOfDay } = getLogicalDates();

 async function loadRows() {
  const { data, error } = await supabase
   .from("matches")
   .select("status, match_date, competition_code")
   .gte("match_date", startOfDay)
   .lte("match_date", endOfDay);

  if (error) throw error;
  return data || [];
 }

 const { hour, minute } = getBudapestTimeParts();
 // A cron 5 percenként fut: a perc pontos értéke helyett 5 perces "slotokat" használunk,
 // így pár másodperces csúszás nem borítja a feltételeket.
 const slot = Math.floor(minute / 5);
 const every = (n, offset = 0) => slot % n === offset;

 let rows = await loadRows();
 let state = analyze(rows, Date.now());
 const before = { ...state };

 const isBeforeMidnightWindow = hour === 23 && minute >= 45;
 const isAfterMidnightWindow = hour === 0 && minute <= 20;
 const isEarlyMorningWindow = hour >= 5 && hour <= 6;
 const listWindow =
  isBeforeMidnightWindow || isAfterMidnightWindow || isEarlyMorningWindow;

 /*
  Döntési logika (a cél: minél kevesebb function-hívás és API-kérés):
  - Nincs teendő -> csak 1 olcsó DB lekérdezés, a futás azonnal véget ér.
  - sync-matches: élő vagy lejárt meccsnél minden futáskor, közelgőnél félóránként,
    ablakoknál 15 percenként, üres napon óránként.
  - sync-results: csak ha van lejárt, még nem lezárt meccs.
  - sync-predictions?mode=live: élő állás és találatok átvezetése (olcsó).
  - sync-team-form: közelgő meccsnél 15 percenként (élő meccsnél kisebb adaggal).
  - sync-predictions (teljes): a team-form futás után 5 perccel.
  - train-model: napi egyszer 04:00-04:04 között (budapesti idő).
 */

 const shouldSyncMatches =
  state.hasLive ||
  state.hasDue ||
  (state.hasUpcoming && every(6)) ||
  (listWindow && every(3)) ||
  (state.total === 0 && every(12));

 let matches = null;
 let results = null;
 let livePredictions = null;
 let teamForm = null;
 let predictions = null;
 let training = null;

 if (shouldSyncMatches) {
  // Ha már vannak mai meccsek, csak azokat a bajnokságokat kérdezzük le.
  const useFilter = state.total > 0 && !listWindow && state.competitions.length > 0;
  const query = useFilter ? `?competitions=${state.competitions.join(",")}` : "";

  matches = await callFunction("sync-matches", { query, estimateMs: 9000 });

  rows = await loadRows();
  state = analyze(rows, Date.now());

  if (state.hasDue) {
   results = await callFunction("sync-results", { estimateMs: 6000 });
   rows = await loadRows();
   state = analyze(rows, Date.now());
  }

  const finishedIncreased = state.finished > before.finished;

  if (before.hasLive || state.hasLive || before.hasDue || finishedIncreased) {
   livePredictions = await callFunction("sync-predictions", {
    query: "?mode=live",
    estimateMs: 5000
   });
  }
 }

 const shouldSyncTeamForm = state.total > 0 && state.hasUpcoming && every(3, 1);

 if (shouldSyncTeamForm) {
  teamForm = await callFunction("sync-team-form", {
   query: state.hasLive ? "?batch=3" : "",
   estimateMs: 9000
  });
 }

 const shouldSyncPredictions =
  state.total > 0 && (state.hasUpcoming || listWindow) && every(3, 2);

 if (shouldSyncPredictions) {
  predictions = await callFunction("sync-predictions", { estimateMs: 9000 });
 }

 // Napi egyszer automata tanulás, budapesti idő szerint 04:00-04:04 között
 if (hour === 4 && minute < 5) {
  training = await callFunction("train-model", { estimateMs: 8000 });
 }

 const decision = {
  budapestHour: hour,
  budapestMinute: minute,
  slot,
  todayCount: state.total,
  hasLive: state.hasLive,
  hasUpcoming: state.hasUpcoming,
  hasDue: state.hasDue,
  finished: state.finished,
  listWindow,
  shouldSyncMatches,
  shouldSyncTeamForm,
  shouldSyncPredictions,
  elapsedMs: Date.now() - started
 };

 console.log("daily-sync kész", decision);

 return new Response(
  JSON.stringify({
   ok: true,
   matches,
   results,
   livePredictions,
   teamForm,
   predictions,
   training,
   decision
  }),
  {
   status: 200,
   headers: { "content-type": "application/json" }
  }
 );
};

export const config = {
 schedule: "*/5 * * * *"
};
