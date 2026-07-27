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

const EXTRACT_SYSTEM = `You are an Indian credit-card rewards data extractor. From the provided live web search context about a card, extract its CURRENT reward structure as RAW FACTS. DO NOT do percentage math yourself — just report the numbers as the card states them. Output ONLY valid JSON matching this schema:
{"name":"<official card name>",
"ptval":<rupee value of ONE reward point; if the card is cashback/percentage-based use 1>,
"cap":<overall monthly reward rupee CAP in rupees, 0 if none>,
"base":{"pointsPer":<points earned>,"perSpend":<per how many rupees spent>,"pct":<OR a direct cashback percent if the card states a %, else null>},
"rates":[{"cat":"online|apparel|departmental|dining|travel|groceries|fuel|utilities|general","scope":"online|offline|any","merchants":["<named merchant/app if specific, else empty>"],"pointsPer":<points>,"perSpend":<per rupees>,"pct":<OR direct percent if stated, else null>,"capNote":"<short if tier-specific cap>"}],
"summary":"<one plain-English sentence, max 25 words, as the card advertises it>"}
CRITICAL RULES:
- Report earn as it is written. "2 reward points per ₹125" -> pointsPer:2, perSpend:125. "10X reward points" means 10 times the BASE points, so pointsPer = 10 × (base pointsPer), perSpend = base perSpend. "5% cashback" -> pct:5, pointsPer:null, perSpend:null.
- NEVER put a points multiplier (like "10X" or "10 points") directly into a percent field. Percentages and point-counts are different.
- 'ptval' is rupees per single point (often 0.20–1.00 for Indian cards). If unknown, use 0.25.
- Categories: "apparel"=clothing/fashion/footwear (Myntra, Ajio, Lifestyle); "departmental"=department/retail chains & hypermarkets (Shoppers Stop, Pantaloons, Reliance Trends, D-Mart).
- Use only facts in the context; if a value is unknown use null/0/empty rather than inventing. JSON only.`;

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

function toPct(spec, ptval, flags) {
  if (!spec) return 0;
  let pct;
  if (spec.pct != null && spec.pct !== "" && !isNaN(spec.pct)) {
    pct = Number(spec.pct);
  } else if (spec.pointsPer > 0 && spec.perSpend > 0) {
    pct = (Number(spec.pointsPer) * Number(ptval) / Number(spec.perSpend)) * 100;
  } else {
    return 0;
  }
  if (!isFinite(pct) || pct < 0) return 0;
  if (pct > 20) { flags.push(`capped an implausible ${pct.toFixed(0)}% to 20%`); pct = 20; }
  return Math.round(pct * 100) / 100;
}
function normalizeCard(raw) {
  const flags = [];
  const ptval = (raw.ptval > 0 ? Number(raw.ptval) : 0.25);
  const base = toPct(raw.base, ptval, flags);
  const boost = {};
  const tiers = [];
  (raw.rates || []).forEach(rt => {
    const pct = toPct(rt, ptval, flags);
    if (pct <= 0) return;
    const cat = rt.cat || "general";
    const merchants = Array.isArray(rt.merchants) ? rt.merchants.filter(Boolean) : [];
    if (cat !== "general" && (!boost[cat] || pct > boost[cat])) boost[cat] = pct;
    tiers.push({ label: merchants.length ? merchants.join(", ") : cat, cat, scope: rt.scope || "any", merchants, rate: pct, capNote: rt.capNote || "" });
  });
  return { name: raw.name || "", base: base || 1, cap: raw.cap > 0 ? Number(raw.cap) : 0, ptval, boost, tiers, summary: raw.summary || "", _flags: flags };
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
    const raw = await groqExtract(cardName, context);
    const extracted = normalizeCard(raw);
    await cacheSet(cardKey, extracted);
    return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ card: extracted, source: "live" }) };
  } catch (e) {
    return { statusCode: 502, headers: JSON_HEADERS, body: JSON.stringify({ error: String(e.message || e) }) };
  }
};
