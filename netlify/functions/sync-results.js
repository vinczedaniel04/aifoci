const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(body)
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

exports.handler = async function (event) {
  try {
    // Opcionális belső védelem: csak akkor kötelező, ha az INTERNAL_TOKEN be van állítva.
    const internalToken = process.env.INTERNAL_TOKEN;
    if (internalToken) {
      const headers = event?.headers || {};
      const provided = headers["x-internal-token"] || headers["X-Internal-Token"] || "";
      if (!safeEqual(provided, internalToken)) {
        return json(401, { error: "Nincs jogosultság." });
      }
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const footballToken = process.env.FOOTBALL_DATA_API_KEY;

    if (!supabaseUrl || !supabaseKey || !footballToken) {
      return json(500, { error: "Hiányzó API kulcsok" });
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    const now = new Date();

    const MATCH_DURATION_MS = 110 * 60 * 1000; // várható meccshossz
    const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // ennél régebbi függő meccsel nem foglalkozunk

    const dueFrom = new Date(now.getTime() - MAX_AGE_MS).toISOString();
    const dueTo = new Date(now.getTime() - MATCH_DURATION_MS).toISOString();

    // 1. Függő meccsek, amiknek a számítás szerint már vége kellene legyen.
    //    Halasztott / törölt meccsekkel nem terheljük az API-t.
    const { data: pending, error: dbError } = await supabase
      .from("matches")
      .select("match_id, match_date, status")
      .not("status", "in", "(FINISHED,POSTPONED,CANCELLED,SUSPENDED)")
      .gte("match_date", dueFrom)
      .lte("match_date", dueTo);

    if (dbError) throw dbError;

    const dueIds = new Set((pending || []).map((m) => m.match_id));

    if (dueIds.size === 0) {
      return json(200, {
        ok: true,
        message: "Nincs lejárt, frissítendő mérkőzés",
        updated_count: 0
      });
    }

    // 2. Csak ilyenkor hívjuk az API-t.
    const dateFrom = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const dateTo = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const response = await fetch(
      `https://api.football-data.org/v4/matches?status=FINISHED&dateFrom=${dateFrom}&dateTo=${dateTo}`,
      { headers: { "X-Auth-Token": footballToken } }
    );

    if (response.status === 429) {
      return json(200, {
        ok: false,
        rate_limited: true,
        message: "Az API rate limitet jelzett, a következő futásnál újra próbáljuk.",
        updated_count: 0
      });
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`API hiba: ${response.status} ${text}`);
    }

    const data = await response.json();
    const finishedFromApi = data.matches || [];

    // 3. Csak azokat frissítjük, amik tényleg nálunk vannak és függőben voltak.
    const relevant = finishedFromApi.filter((m) => dueIds.has(m.id));

    if (relevant.length === 0) {
      return json(200, {
        ok: true,
        message: "Az API-ban még nem jelentek meg a végeredmények",
        due_count: dueIds.size,
        updated_count: 0
      });
    }

    // 4. UPDATE (nem upsert), hogy ne jöhessenek létre félkész sorok.
    const stamp = new Date().toISOString();
    const errors = [];

    await Promise.all(
      relevant.map(async (m) => {
        const { error } = await supabase
          .from("matches")
          .update({
            status: "FINISHED",
            full_time_home: m.score?.fullTime?.home ?? null,
            full_time_away: m.score?.fullTime?.away ?? null,
            half_time_home: m.score?.halfTime?.home ?? null,
            half_time_away: m.score?.halfTime?.away ?? null,
            live_home: m.score?.fullTime?.home ?? null,
            live_away: m.score?.fullTime?.away ?? null,
            source_updated_at: stamp,
            updated_at: stamp
          })
          .eq("match_id", m.id);

        if (error) errors.push({ match_id: m.id, error: error.message });
      })
    );

    return json(200, {
      ok: errors.length === 0,
      message: "Végeredmények frissítve",
      due_count: dueIds.size,
      updated_count: relevant.length - errors.length,
      errors
    });
  } catch (error) {
    return json(500, { error: error.message || "Ismeretlen hiba" });
  }
};
