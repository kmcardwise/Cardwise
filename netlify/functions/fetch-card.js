// CardWise backend: live card lookup.
// Flow: Supabase cache (30d) -> Tavily web search -> Groq (Llama) extraction -> cache -> return.
// Keys come from Netlify environment variables, NEVER from the client.

const GROQ_KEY = process.env.GROQ_API_KEY;
const TAVILY_KEY = process.env.TAVILY_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;               // e.g. https://abcd.supabase.co
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY; // service role key (server-side only, safe here)
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const CACHE_DAYS = 30;

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const EXTRACT_SYSTEM = `You are an Indian credit-card rewards engine. From the provided live web search context about a card, extract its CURRENT reward structure precisely. Output ONLY valid JSON matching this schema, nothing else:
{"name":"<official card name>","base":<base reward percent as a number>,"cap":<overall monthly reward rupee cap as a number, 0 if none>,
"boost":{"online":<pct>,"dining":<pct>,"travel":<pct>,"groceries":<pct>,"fuel":<pct>,"utilities":<pct>},
"tiers":[{"label":"<short>","cat":"online|dining|travel|groceries|fuel|utilities|general","scope":"online|offline|any","merchants":["<named merchant/app if specific>"],"rate":<pct>,"capNote":"<short if tier-specific cap>"}],
"summary":"<one plain-English sentence, max 25 words>"}
Rules: omit boost keys that don't apply (or set 0). In 'tiers', name specific accelerated merchants (Amazon, Flipkart, Swiggy, etc.) and split online vs offline where they differ; max ~6 tiers. Use only facts present in the context; if a value is unknown, use a sensible 0/empty rather than inventing. JSON only.`;

async function cacheGet(cardKey) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return null;
  try {
    const url = `${SUPABASE_URL}/rest/v1/card_cache?card_key=eq.${encodeURIComponent(cardKey)}&select=payload,updated_at`;
    const r = await fetch(url, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` }
    });
    if (!r.ok) return null;
    const rows = await r.json();
    if (!rows.length) return null;
    const ageMs = Date.now() - new Date(rows[0].updated_at).getTime();
    if (ageMs > CACHE_DAYS * 864e5) return null; // stale
    return rows[0].payload;
  } catch (e) { return null; }
}

async function cacheSet(cardKey, payload) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
  try {
    // upsert (on_conflict=card_key)
    await fetch(`${SUPABASE_URL}/rest/v1/card_cache?on_conflict=card_key`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates"
      },
      body: JSON.stringify([{ card_key: cardKey, payload, updated_at: new Date().toISOString() }])
    });
  } catch (e) { /* non-fatal */ }
}

async function tavilySearch(cardName) {
  const query = `${cardName} credit card reward structure rate points milestones caps exclusions India current`;
  const r = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: TAVILY_KEY,
      query,
      search_depth: "advanced",
      max_results: 4
    })
  });
  if (!r.ok) throw new Error(`Tavily error ${r.status}`);
  const data = await r.json();
  let ctx = "";
  (data.results || []).forEach((res, i) => {
    ctx += `[Source ${i + 1}] ${res.title}\n${res.url}\n${res.content}\n\n`;
  });
  return ctx.trim();
}

async function groqExtract(cardName, context) {
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: EXTRACT_SYSTEM },
        { role: "user", content: `Target card: ${cardName}\n\n[Web context]\n${context}` }
      ]
    })
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`Groq error ${r.status}: ${t.slice(0, 200)}`);
  }
  const data = await r.json();
  const txt = data.choices?.[0]?.message?.content || "";
  return JSON.parse(txt);
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: JSON_HEADERS, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: "POST only" }) };

  if (!GROQ_KEY || !TAVILY_KEY) {
    return { statusCode: 500, headers: JSON_HEADERS, body: JSON.stringify({ error: "Server not configured: missing GROQ_API_KEY or TAVILY_API_KEY" }) };
  }

  let cardName;
  try { cardName = (JSON.parse(event.body || "{}").card || "").trim(); }
  catch { return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Bad JSON body" }) }; }
  if (!cardName) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Missing 'card'" }) };

  const cardKey = cardName.toLowerCase().replace(/\s+/g, " ").trim();

  // 1) cache
  const cached = await cacheGet(cardKey);
  if (cached) return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ card: cached, source: "cache" }) };

  // 2) live fetch
  try {
    const context = await tavilySearch(cardName);
    if (!context) return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ card: null, source: "live", note: "No web results" }) };
    const extracted = await groqExtract(cardName, context);
    await cacheSet(cardKey, extracted);
    return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ card: extracted, source: "live" }) };
  } catch (e) {
    return { statusCode: 502, headers: JSON_HEADERS, body: JSON.stringify({ error: String(e.message || e) }) };
  }
};
