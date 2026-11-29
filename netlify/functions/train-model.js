const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

function safeEqual(a, b) {
 const x = Buffer.from(String(a));
 const y = Buffer.from(String(b));
 return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Opcionális belső védelem: csak akkor kötelező, ha az INTERNAL_TOKEN env be van állítva.
function isInternalAuthorized(event) {
 const expected = process.env.INTERNAL_TOKEN;
 if (!expected) return true;
 const headers = event?.headers || {};
 const provided = headers["x-internal-token"] || headers["X-Internal-Token"] || "";
 return safeEqual(provided, expected);
}

/*
 Modell-finomhangolás v2

 Alapelvek:
 1. Előbb MÉRÜNK (Brier-score, log-loss, kalibráció az alapvonalhoz képest), és csak utána módosítunk.
 2. Paramétert csak akkor mozdítunk, ha az eltérés statisztikailag is látszik (kellő minta, 1-2 szórás).
 3. Napi lépés kicsi és korlátos, holtsáv (deadband) véd a zaj ellen.
 4. A kevés adatból nem hangolható dolgokat (forma-súly, regresszió) nem piszkáljuk.
 5. Minden döntés indoklása bekerül a training logba (metrics.decisions).
 ?dry=1 -> csak számol és visszaadja az eredményt, nem ír az adatbázisba.
*/

const MIN_ROWS_FOR_UPDATE = 40;
const MIN_ROWS_FOR_GOAL_SCALE = 80;
const MIN_YES_TIPS = 30;

const TARGET_PRECISION_OVER = 0.68;
const TARGET_PRECISION_BTTS = 0.68;
const TARGET_PRECISION_HT = 0.72;

function clamp(value, min, max) {
 return Math.max(min, Math.min(max, value));
}

function num(value, fallback = 0) {
 const n = Number(value);
 return Number.isFinite(n) ? n : fallback;
}

function numOrNull(value) {
 if (value === null || value === undefined || value === "") return null;
 const n = Number(value);
 return Number.isFinite(n) ? n : null;
}

function mean(values) {
 if (!values.length) return 0;
 return values.reduce((sum, x) => sum + x, 0) / values.length;
}

function sd(values) {
 if (values.length < 2) return 0;
 const m = mean(values);
 return Math.sqrt(values.reduce((sum, x) => sum + (x - m) ** 2, 0) / (values.length - 1));
}

function round(value, digits = 4) {
 return Number(Number(value).toFixed(digits));
}

function rate(hits, total) {
 return total ? hits / total : 0;
}

function diffSettings(oldSettings, newSettings) {
 const changes = {};

 for (const key of Object.keys(newSettings)) {
  const oldValue = oldSettings[key];
  const newValue = newSettings[key];

  changes[key] = {
   old: oldValue,
   new: newValue,
   diff: Number((newValue - oldValue).toFixed(4))
  };
 }

 return changes;
}

// ---------- mérőszámok ----------

function binaryScores(pairs) {
 // pairs: [{ p: 0..1, o: 0|1 }]
 if (pairs.length < 10) return null;

 const brier = mean(pairs.map(({ p, o }) => (p - o) ** 2));
 const base = mean(pairs.map(({ o }) => o));
 const brierBase = mean(pairs.map(({ o }) => (base - o) ** 2));

 const logLoss = mean(
  pairs.map(({ p, o }) => {
   const q = clamp(p, 0.01, 0.99);
   return -(o * Math.log(q) + (1 - o) * Math.log(1 - q));
  })
 );

 return {
  n: pairs.length,
  brier: round(brier),
  brier_baseline: round(brierBase),
  // pozitív érték = jobb, mint ha mindig az átlagos gyakoriságot mondanánk
  skill: brierBase > 0 ? round(1 - brier / brierBase) : null,
  log_loss: round(logLoss),
  mean_predicted: round(mean(pairs.map(({ p }) => p))),
  actual_rate: round(base)
 };
}

function calibrationBins(pairs) {
 const bins = [
  { label: "<40%", min: 0, max: 0.4 },
  { label: "40-50%", min: 0.4, max: 0.5 },
  { label: "50-60%", min: 0.5, max: 0.6 },
  { label: "60-70%", min: 0.6, max: 0.7 },
  { label: "70%+", min: 0.7, max: 1.01 }
 ];

 return bins.map((bin) => {
  const items = pairs.filter(({ p }) => p >= bin.min && p < bin.max);

  return {
   bin: bin.label,
   count: items.length,
   avg_predicted: items.length ? round(mean(items.map(({ p }) => p)) * 100, 1) : null,
   actual_rate: items.length ? round(mean(items.map(({ o }) => o)) * 100, 1) : null
  };
 });
}

function multiclassScores(rowsWithProbs) {
 if (rowsWithProbs.length < 10) return null;

 const brier = mean(
  rowsWithProbs.map((r) => {
   const oH = r.outcome === "H" ? 1 : 0;
   const oD = r.outcome === "D" ? 1 : 0;
   const oA = r.outcome === "A" ? 1 : 0;
   return (r.pH - oH) ** 2 + (r.pD - oD) ** 2 + (r.pA - oA) ** 2;
  })
 );

 const fH = rate(rowsWithProbs.filter((r) => r.outcome === "H").length, rowsWithProbs.length);
 const fD = rate(rowsWithProbs.filter((r) => r.outcome === "D").length, rowsWithProbs.length);
 const fA = rate(rowsWithProbs.filter((r) => r.outcome === "A").length, rowsWithProbs.length);

 const brierBase = mean(
  rowsWithProbs.map((r) => {
   const oH = r.outcome === "H" ? 1 : 0;
   const oD = r.outcome === "D" ? 1 : 0;
   const oA = r.outcome === "A" ? 1 : 0;
   return (fH - oH) ** 2 + (fD - oD) ** 2 + (fA - oA) ** 2;
  })
 );

 const logLoss = mean(
  rowsWithProbs.map((r) => {
   const p = r.outcome === "H" ? r.pH : r.outcome === "D" ? r.pD : r.pA;
   return -Math.log(clamp(p, 0.01, 0.99));
  })
 );

 return {
  n: rowsWithProbs.length,
  brier: round(brier),
  brier_baseline: round(brierBase),
  skill: brierBase > 0 ? round(1 - brier / brierBase) : null,
  log_loss: round(logLoss),
  mean_pred_home: round(mean(rowsWithProbs.map((r) => r.pH))),
  mean_pred_draw: round(mean(rowsWithProbs.map((r) => r.pD))),
  mean_pred_away: round(mean(rowsWithProbs.map((r) => r.pA))),
  actual_home: round(fH),
  actual_draw: round(fD),
  actual_away: round(fA)
 };
}

// Küszöb léptetése holtsávval és minimális mintával.
function stepThreshold({ name, current, yesCount, yesHits, target, min, max, decisions }) {
 const step = 0.005;

 if (yesCount < MIN_YES_TIPS) {
  decisions.push({
   param: name,
   action: "nincs változás",
   reason: `kevés IGEN tipp (${yesCount}/${MIN_YES_TIPS})`
  });
  return current;
 }

 const precision = yesHits / yesCount;
 const se = Math.sqrt((precision * (1 - precision)) / yesCount);
 const info = `pontosság ${(precision * 100).toFixed(1)}% ± ${(se * 100).toFixed(1)}, cél ${(target * 100).toFixed(0)}%, ${yesCount} tipp`;

 if (precision + se < target) {
  decisions.push({ param: name, action: "szigorítás", reason: info });
  return clamp(current + step, min, max);
 }

 if (precision - se > target + 0.08) {
  decisions.push({ param: name, action: "lazítás", reason: info });
  return clamp(current - step, min, max);
 }

 decisions.push({ param: name, action: "nincs változás", reason: `holtsávban: ${info}` });
 return current;
}

exports.handler = async function (event) {
 if (!isInternalAuthorized(event)) {
  return {
   statusCode: 401,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({ error: "Nincs jogosultság." })
  };
 }

 const dryRun = String(event?.queryStringParameters?.dry || "") === "1";

 let supabase = null;

 try {
  supabase = createClient(
   process.env.SUPABASE_URL,
   process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  async function insertTrainingLog(payload) {
   if (dryRun) return;

   try {
    const { error } = await supabase.from("model_training_logs").insert(payload);
    if (error) throw error;
   } catch (err) {
    console.error("model_training_logs insert failed:", err.message);
   }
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

  // A gól-skála oszlopok opcionálisak (lásd a CHANGES.md SQL-jét). Ha nincsenek, ezt a lépést kihagyjuk.
  const hasScaleColumns = "home_goal_scale" in settingsRow && "away_goal_scale" in settingsRow;

  const oldSettings = {
   home_advantage: num(settingsRow.home_advantage, 0.05),
   over25_threshold: num(settingsRow.over25_threshold, 0.58),
   btts_threshold: num(settingsRow.btts_threshold, 0.58),
   ht_over05_threshold: num(settingsRow.ht_over05_threshold, 0.68),
   min_total_goals_for_over: num(settingsRow.min_total_goals_for_over, 2.5),
   min_team_goal_for_btts: num(settingsRow.min_team_goal_for_btts, 0.90),
   mean_regression_strength: num(settingsRow.mean_regression_strength, 0.35),
   form_boost_weight: num(settingsRow.form_boost_weight, 0.35)
  };

  if (hasScaleColumns) {
   oldSettings.home_goal_scale = num(settingsRow.home_goal_scale, 1);
   oldSettings.away_goal_scale = num(settingsRow.away_goal_scale, 1);
  }

  const { data: finishedRows, error: finishedError } = await supabase
   .from("predictions_history")
   .select(`
    match_id,
    competition_code,
    match_date,
    predicted_home_goals,
    predicted_away_goals,
    predicted_1x2_pick,
    predicted_home_win_probability,
    predicted_draw_probability,
    predicted_away_win_probability,
    predicted_over25_probability,
    predicted_btts_probability,
    predicted_ht_over05_probability,
    final_over25_tip,
    final_btts_tip,
    final_ht_over05_tip,
    actual_home_goals,
    actual_away_goals,
    half_time_home,
    half_time_away
   `)
   .eq("status", "FINISHED")
   .not("actual_home_goals", "is", null)
   .not("actual_away_goals", "is", null)
   .order("match_date", { ascending: false })
   .limit(500);

  if (finishedError) throw finishedError;

  const rows = (finishedRows || []).map((r) => {
   const hg = Number(r.actual_home_goals);
   const ag = Number(r.actual_away_goals);

   const pct = (value) => {
    const n = numOrNull(value);
    return n === null ? null : n / 100;
   };

   const hasHt = r.half_time_home != null && r.half_time_away != null;

   return {
    league: r.competition_code || "UNKNOWN",
    hg,
    ag,
    total: hg + ag,
    outcome: hg > ag ? "H" : hg < ag ? "A" : "D",
    predHg: numOrNull(r.predicted_home_goals),
    predAg: numOrNull(r.predicted_away_goals),
    pH: pct(r.predicted_home_win_probability),
    pD: pct(r.predicted_draw_probability),
    pA: pct(r.predicted_away_win_probability),
    pOver: pct(r.predicted_over25_probability),
    pBtts: pct(r.predicted_btts_probability),
    pHt: pct(r.predicted_ht_over05_probability),
    htOver: hasHt ? (Number(r.half_time_home) + Number(r.half_time_away) > 0 ? 1 : 0) : null,
    tipOver: r.final_over25_tip === "2,5 FELETT",
    tipBtts: r.final_btts_tip === "IGEN",
    tipHt: r.final_ht_over05_tip === "0,5 FELETT",
    // a tárolt tipp HOME/DRAW/AWAY, az eredmény H/D/A: egységesítjük
    pick: { HOME: "H", DRAW: "D", AWAY: "A" }[r.predicted_1x2_pick] || null
   };
  });

  const n = rows.length;

  // ---------- mérések ----------
  const overPairs = rows.filter((r) => r.pOver !== null).map((r) => ({ p: r.pOver, o: r.total >= 3 ? 1 : 0 }));
  const bttsPairs = rows.filter((r) => r.pBtts !== null).map((r) => ({ p: r.pBtts, o: r.hg > 0 && r.ag > 0 ? 1 : 0 }));
  const htPairs = rows.filter((r) => r.pHt !== null && r.htOver !== null).map((r) => ({ p: r.pHt, o: r.htOver }));
  const homePairs = rows.filter((r) => r.pH !== null).map((r) => ({ p: r.pH, o: r.outcome === "H" ? 1 : 0 }));
  const rowsWith1x2 = rows.filter((r) => r.pH !== null && r.pD !== null && r.pA !== null);

  const goalRows = rows.filter((r) => r.predHg !== null && r.predAg !== null);

  const diagnostics = {
   sample_size: n,
   one_x_two: multiclassScores(rowsWith1x2),
   over25: binaryScores(overPairs),
   btts: binaryScores(bttsPairs),
   ht_over05: binaryScores(htPairs),
   calibration_over25: calibrationBins(overPairs),
   calibration_btts: calibrationBins(bttsPairs),
   calibration_home_win: calibrationBins(homePairs),
   goals: goalRows.length
    ? {
       n: goalRows.length,
       mean_pred_home: round(mean(goalRows.map((r) => r.predHg)), 3),
       mean_actual_home: round(mean(goalRows.map((r) => r.hg)), 3),
       mean_pred_away: round(mean(goalRows.map((r) => r.predAg)), 3),
       mean_actual_away: round(mean(goalRows.map((r) => r.ag)), 3)
      }
    : null
  };

  // ---------- régi (admin felületen megjelenő) mutatók ----------
  const winnerHits = rows.filter((r) => r.pick && r.pick === r.outcome).length;
  const overHits = rows.filter((r) => r.tipOver === (r.total >= 3)).length;
  const bttsHits = rows.filter((r) => r.tipBtts === (r.hg > 0 && r.ag > 0)).length;
  const htRows = rows.filter((r) => r.htOver !== null);
  const htHits = htRows.filter((r) => r.tipHt === (r.htOver === 1)).length;

  const overYes = rows.filter((r) => r.tipOver);
  const overYesHits = overYes.filter((r) => r.total >= 3).length;
  const bttsYes = rows.filter((r) => r.tipBtts);
  const bttsYesHits = bttsYes.filter((r) => r.hg > 0 && r.ag > 0).length;
  const htYes = htRows.filter((r) => r.tipHt);
  const htYesHits = htYes.filter((r) => r.htOver === 1).length;
  const homeFavs = rows.filter((r) => r.pH !== null && r.pH >= 0.5);
  const homeFavMisses = homeFavs.filter((r) => r.outcome !== "H").length;

  const leagueStats = {};
  for (const r of rows) {
   if (!leagueStats[r.league]) {
    leagueStats[r.league] = { total: 0, winner: 0, over: 0, btts: 0, ht: 0, htTotal: 0 };
   }
   const s = leagueStats[r.league];
   s.total += 1;
   if (r.pick && r.pick === r.outcome) s.winner += 1;
   if (r.tipOver === (r.total >= 3)) s.over += 1;
   if (r.tipBtts === (r.hg > 0 && r.ag > 0)) s.btts += 1;
   if (r.htOver !== null) {
    s.htTotal += 1;
    if (r.tipHt === (r.htOver === 1)) s.ht += 1;
   }
  }

  const leagueBreakdown = Object.entries(leagueStats)
   .map(([code, s]) => ({
    competition_code: code,
    total: s.total,
    winner_rate: round(rate(s.winner, s.total) * 100, 2),
    over_rate: round(rate(s.over, s.total) * 100, 2),
    btts_rate: round(rate(s.btts, s.total) * 100, 2),
    ht_over_rate: round(rate(s.ht, s.htTotal) * 100, 2)
   }))
   .sort((a, b) => b.total - a.total);

  const decisions = [];
  const newSettings = { ...oldSettings };

  if (n < MIN_ROWS_FOR_UPDATE) {
   decisions.push({
    param: "összes",
    action: "nincs változás",
    reason: `kevés lezárt meccs (${n}/${MIN_ROWS_FOR_UPDATE}), egyelőre csak mérünk`
   });
  } else {
   // 1. Hazai pálya: a megjósolt és a tényleges hazai győzelmi arány eltérése, szignifikancia-kapuval.
   if (homePairs.length >= MIN_ROWS_FOR_UPDATE) {
    const predicted = mean(homePairs.map((x) => x.p));
    const actual = mean(homePairs.map((x) => x.o));
    const se = Math.sqrt((actual * (1 - actual)) / homePairs.length);
    const z = se > 0 ? (actual - predicted) / se : 0;

    if (Math.abs(z) > 2) {
     const direction = actual > predicted ? 1 : -1;
     newSettings.home_advantage = clamp(oldSettings.home_advantage + direction * 0.005, 0.01, 0.15);
     decisions.push({
      param: "home_advantage",
      action: direction > 0 ? "növelés" : "csökkentés",
      reason: `megjósolt hazai győzelem ${(predicted * 100).toFixed(1)}%, tényleges ${(actual * 100).toFixed(1)}% (z=${z.toFixed(2)})`
     });
    } else {
     decisions.push({
      param: "home_advantage",
      action: "nincs változás",
      reason: `eltérés nem szignifikáns (megjósolt ${(predicted * 100).toFixed(1)}%, tényleges ${(actual * 100).toFixed(1)}%, z=${z.toFixed(2)})`
     });
    }
   }

   // 2. Küszöbök: csak elég IGEN tippnél, holtsávval, 0.005-ös lépésekkel.
   newSettings.over25_threshold = stepThreshold({
    name: "over25_threshold",
    current: oldSettings.over25_threshold,
    yesCount: overYes.length,
    yesHits: overYesHits,
    target: TARGET_PRECISION_OVER,
    min: 0.5,
    max: 0.68,
    decisions
   });

   newSettings.btts_threshold = stepThreshold({
    name: "btts_threshold",
    current: oldSettings.btts_threshold,
    yesCount: bttsYes.length,
    yesHits: bttsYesHits,
    target: TARGET_PRECISION_BTTS,
    min: 0.5,
    max: 0.68,
    decisions
   });

   newSettings.ht_over05_threshold = stepThreshold({
    name: "ht_over05_threshold",
    current: oldSettings.ht_over05_threshold,
    yesCount: htYes.length,
    yesHits: htYesHits,
    target: TARGET_PRECISION_HT,
    min: 0.6,
    max: 0.78,
    decisions
   });

   // 3. Gól-skála (opcionális oszlopok): szisztematikus alul- vagy felülbecslés korrigálása, szignifikancia-kapuval.
   if (hasScaleColumns) {
    if (goalRows.length >= MIN_ROWS_FOR_GOAL_SCALE) {
     for (const [side, predKey, actKey, scaleKey] of [
      ["hazai", "predHg", "hg", "home_goal_scale"],
      ["vendég", "predAg", "ag", "away_goal_scale"]
     ]) {
      const predicted = goalRows.map((r) => r[predKey]);
      const actual = goalRows.map((r) => r[actKey]);
      const meanPred = mean(predicted);
      const meanAct = mean(actual);
      const errors = goalRows.map((r) => r[actKey] - r[predKey]);
      const se = sd(errors) / Math.sqrt(goalRows.length);
      const z = se > 0 ? (meanAct - meanPred) / se : 0;
      const ratio = meanPred > 0 ? meanAct / meanPred : 1;

      if (Math.abs(z) > 2) {
       const factor = clamp(1 + (ratio - 1) * 0.25, 0.97, 1.03);
       newSettings[scaleKey] = clamp(oldSettings[scaleKey] * factor, 0.85, 1.15);
       decisions.push({
        param: scaleKey,
        action: ratio > 1 ? "növelés" : "csökkentés",
        reason: `${side} gólok: várt ${meanPred.toFixed(2)}, tényleges ${meanAct.toFixed(2)} (z=${z.toFixed(2)})`
       });
      } else {
       decisions.push({
        param: scaleKey,
        action: "nincs változás",
        reason: `${side} gólok: várt ${meanPred.toFixed(2)}, tényleges ${meanAct.toFixed(2)}, eltérés nem szignifikáns (z=${z.toFixed(2)})`
       });
      }
     }
    } else {
     decisions.push({
      param: "gól-skála",
      action: "nincs változás",
      reason: `kevés meccs a várt góllal (${goalRows.length}/${MIN_ROWS_FOR_GOAL_SCALE})`
     });
    }
   }

   decisions.push({
    param: "mean_regression_strength, form_boost_weight, min_total_goals_for_over, min_team_goal_for_btts",
    action: "nincs változás",
    reason: "ezeket a jelenlegi adatmennyiségből nem lehet megbízhatóan hangolni, ezért nem módosítjuk"
   });
  }

  for (const key of Object.keys(newSettings)) {
   newSettings[key] = round(newSettings[key], 4);
  }

  const changes = diffSettings(oldSettings, newSettings);
  const changed = Object.values(changes).some((c) => c.diff !== 0);

  const metrics = {
   overall: {
    winner_rate: round(rate(winnerHits, n) * 100, 2),
    over_rate: round(rate(overHits, n) * 100, 2),
    btts_rate: round(rate(bttsHits, n) * 100, 2),
    ht_over_rate: round(rate(htHits, htRows.length) * 100, 2)
   },
   pick_breakdown: {
    actual_draw_rate: round(rate(rows.filter((r) => r.outcome === "D").length, n) * 100, 2),
    actual_over_rate: round(rate(rows.filter((r) => r.total >= 3).length, n) * 100, 2),
    actual_ht_over_rate: round(rate(htRows.filter((r) => r.htOver === 1).length, htRows.length) * 100, 2)
   },
   miss_breakdown: {
    home_favorite_checks: homeFavs.length,
    home_favorite_miss_rate: round(rate(homeFavMisses, homeFavs.length) * 100, 2),
    over_yes_pick_count: overYes.length,
    over_yes_miss_rate: round((1 - rate(overYesHits, overYes.length)) * 100, 2),
    btts_yes_pick_count: bttsYes.length,
    btts_yes_miss_rate: round((1 - rate(bttsYesHits, bttsYes.length)) * 100, 2),
    ht_over_pick_count: htYes.length,
    ht_over_miss_rate: round((1 - rate(htYesHits, htYes.length)) * 100, 2)
   },
   diagnostics,
   decisions
  };

  if (n < 5) {
   const body = { ok: true, message: "Még kevés lezárt meccs van a tanításhoz.", finished_matches: n };
   await insertTrainingLog({
    matches_analyzed: n,
    old_settings: oldSettings,
    new_settings: oldSettings,
    changes: {},
    metrics: body,
    league_breakdown: [],
    note: "Kevés lezárt meccs, nem módosított beállítást."
   });

   return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
   };
  }

  if (changed && !dryRun) {
   const { error: updateError } = await supabase
    .from("model_settings")
    .update({ ...newSettings, updated_at: new Date().toISOString() })
    .eq("id", settingsRow.id);

   if (updateError) throw updateError;
  }

  await insertTrainingLog({
   matches_analyzed: n,
   old_settings: oldSettings,
   new_settings: newSettings,
   changes,
   metrics,
   league_breakdown: leagueBreakdown,
   note: changed
    ? "Modell finomhangolás (v2): szignifikáns eltérés alapján módosítva."
    : "Modell finomhangolás (v2): mérés lefutott, nem volt indokolt módosítás."
  });

  return {
   statusCode: 200,
   headers: { "content-type": "application/json", "cache-control": "no-store" },
   body: JSON.stringify({
    ok: true,
    dry_run: dryRun,
    finished_matches: n,
    changed,
    old_settings: oldSettings,
    updated_settings: newSettings,
    changes,
    metrics,
    league_breakdown: leagueBreakdown
   })
  };
 } catch (error) {
  if (supabase && !dryRun) {
   try {
    await supabase.from("model_training_logs").insert({
     matches_analyzed: 0,
     old_settings: null,
     new_settings: null,
     changes: null,
     metrics: null,
     league_breakdown: null,
     note: "Sikertelen automata modell tanítás.",
     error: error.message || "Ismeretlen hiba"
    });
   } catch (logError) {
    console.error("Failed to log train-model error:", logError.message);
   }
  }

  return {
   statusCode: 500,
   headers: { "content-type": "application/json" },
   body: JSON.stringify({
    error: error.message || "Ismeretlen hiba"
   })
  };
 }
};
