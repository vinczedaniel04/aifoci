const { createClient } = require("@supabase/supabase-js");

exports.handler = async function () {
try {
const supabase = createClient(
process.env.SUPABASE_URL,
process.env.SUPABASE_SERVICE_ROLE_KEY
);

function getTodayUtcDate() {
// logikai nap (UTC-6 óra), egyezik a sync-predictions ticket_day értékével
return new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const today = getTodayUtcDate();

const { data: ticket, error: ticketError } = await supabase
.from("ai_tickets")
.select("*")
.eq("ticket_day", today)
.maybeSingle();

if (ticketError) throw ticketError;

if (!ticket) {
return {
statusCode: 200,
headers: {
"content-type": "application/json",
"cache-control": "public, max-age=0, must-revalidate",
"netlify-cdn-cache-control": "public, s-maxage=60, stale-while-revalidate=120"
},
body: JSON.stringify({
ok: true,
ticket: null,
picks: []
})
};
}

const { data: picks, error: picksError } = await supabase
.from("ai_ticket_picks")
.select("*")
.eq("ticket_id", ticket.id)
.order("pick_value", { ascending: false });

if (picksError) throw picksError;

return {
statusCode: 200,
headers: {
"content-type": "application/json",
"cache-control": "public, max-age=0, must-revalidate",
"netlify-cdn-cache-control": "public, s-maxage=60, stale-while-revalidate=120"
},
body: JSON.stringify({
ok: true,
ticket,
picks: picks || []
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