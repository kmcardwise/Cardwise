// CardWise: process an uploaded reward-structure PDF.
// Flow: receive PDF text (extracted client-side) + card name ->
//   Groq reads the EFFECTIVE/REVISION date and the full reward structure ->
//   compare effective date to the stored shared version ->
//   if newer (or none stored): update the shared cache for everyone, return the structure.
//   if older: reject with "a newer structure already exists".
// The reward MATH still happens in the app (code), same as web fetch — this only extracts facts.

const GROQ_KEY = process.env.GROQ_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

// Same extraction schema as web fetch, PLUS an effectiveDate the model reads from the document.
const PDF_SYSTEM = `You are an Indian credit-card rewards data extractor working from the OFFICIAL reward-structure document text of ONE card. Extract the COMPLETE current reward structure as RAW FACTS. DO NOT do percentage math. Output ONLY valid JSON:
{"name":"<official card name>",
"effectiveDate":"<the date this document/structure takes effect, as YYYY-MM-DD. Look for 'effective from', 'w.e.f.', 'revised on', 'last updated', 'valid from'. If only a month/year is given use the 1st. If truly none found, null>",
"ptval":<rupee value of ONE reward point; cashback cards use 1>,
"cap":<overall monthly reward rupee cap, 0 if none>,
"base":{"pointsPer":<points>,"perSpend":<per rupees>,"pct":<direct % or null>,"block":<rupee block size or 0>},
"rates":[{"cat":"online|upi|apparel|departmental|dining|travel|groceries|fuel|utilities|general","scope":"online|offline|any","method":"card|upi|any","merchants":["<named if specific>"],"pointsPer":<points>,"perSpend":<per rupees>,"pct":<% or null>,"minTxn":<per-txn minimum or 0>,"block":<block size or 0>,"catCap":<this category's monthly rupee cap or 0>,"capNote":"<short>"}],
"exclusions":["<spend types earning no rewards: rent, fuel, wallet, EMI, insurance, etc>"],
"summary":"<one plain sentence, max 25 words>"}
RULES:
- "2 reward points per ₹125" -> pointsPer:2, perSpend:125. "10X points" = 10 × base points. "5% cashback" -> pct:5.
- NEVER put a points multiplier directly into a percent field.
- Extract effectiveDate as accurately as possible from the document text — it decides whether this update is accepted.
- Capture ALL caps (overall + per-category), minimums, blocks, UPI rules, method splits, and exclusions present in the text.
- Use only facts in the text; unknown -> null/0/empty. JSON only.`;

function toPct(spec, ptval, flags) {
  if (!spec) return 0;
  let pct;
  if (spec.pct != null && spec.pct !== "" && !isNaN(spec.pct)) pct = Number(spec.pct);
  else if (spec.pointsPer > 0 && spec.perSpend > 0) pct = (Number(spec.pointsPer) * Number(ptval) / Number(spec.perSpend)) * 100;
  else return 0;
  if (!isFinite(pct) || pct < 0) return 0;
  if (pct > 20) { flags.push(`capped an implausible ${pct.toFixed(0)}% to 20%`); pct = 20; }
  return Math.round(pct * 100) / 100;
}
function normalizeCard(raw) {
  const flags = [];
  const ptval = (raw.ptval > 0 ? Number(raw.ptval) : 0.25);
  const base = toPct(raw.base, ptval, flags);
  const baseBlock = (raw.base && raw.base.block > 0) ? Number(raw.base.block)
                   : (raw.base && raw.base.pct == null && raw.base.perSpend > 0) ? Number(raw.base.perSpend) : 0;
  const boost = {};
  const tiers = [];
  (raw.rates || []).forEach(rt => {
    const pct = toPct(rt, ptval, flags);
    if (pct <= 0) return;
    const cat = rt.cat || "general";
    const merchants = Array.isArray(rt.merchants) ? rt.merchants.filter(Boolean) : [];
    if (cat !== "general" && (!boost[cat] || pct > boost[cat])) boost[cat] = pct;
    const block = (rt.block > 0) ? Number(rt.block) : ((rt.pct == null && rt.perSpend > 0) ? Number(rt.perSpend) : 0);
    tiers.push({ label: merchants.length ? merchants.join(", ") : cat, cat, scope: rt.scope || "any", method: rt.method || "any", merchants, rate: pct, capNote: rt.capNote || "", minTxn: (rt.minTxn>0?Number(rt.minTxn):0), block, catCap: (rt.catCap>0?Number(rt.catCap):0) });
  });
  const exclusions = Array.isArray(raw.exclusions) ? raw.exclusions.filter(Boolean).slice(0,12) : [];
  const out = { name: raw.name || "", base: base || 1, cap: raw.cap > 0 ? Number(raw.cap) : 0, ptval, boost, tiers, exclusions, summary: raw.summary || "", _flags: flags };
  if (baseBlock > 0) out.block = baseBlock;
  return out;
}

async function getStoredVersion(cardKey) {
  try {
    const url = `${SUPABASE_URL}/rest/v1/card_cache?card_key=eq.${encodeURIComponent(cardKey)}&select=effective_date,source`;
    const r = await fetch(url, { headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` } });
    if (!r.ok) return null;
    const rows = await r.json();
    return rows.length ? rows[0] : null;
  } catch { return null; }
}
async function saveVersion(cardKey, payload, effectiveDate, userId) {
  await fetch(`${SUPABASE_URL}/rest/v1/card_cache?on_conflict=card_key`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json", Prefer: "resolution=merge-duplicates"
    },
    body: JSON.stringify([{ card_key: cardKey, payload, effective_date: effectiveDate, source: "pdf", updated_by: userId || null, updated_at: new Date().toISOString() }])
  });
}

async function groqExtract(text) {
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GROQ_MODEL, temperature: 0, response_format: { type: "json_object" },
      messages: [
        { role: "system", content: PDF_SYSTEM },
        { role: "user", content: `Reward-structure document text:\n\n${text.slice(0, 24000)}` }
      ]
    })
  });
  if (!r.ok) { const t = await r.text(); throw new Error(`Groq error ${r.status}: ${t.slice(0,200)}`); }
  const data = await r.json();
  return JSON.parse(data.choices?.[0]?.message?.content || "{}");
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: JSON_HEADERS, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: "POST only" }) };
  if (!GROQ_KEY) return { statusCode: 500, headers: JSON_HEADERS, body: JSON.stringify({ error: "Server not configured" }) };

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Bad JSON" }) }; }

  const cardName = (body.card || "").trim();
  const pdfText = (body.text || "").trim();  // extracted client-side from the PDF
  const userId = body.userId || null;
  if (!cardName || !pdfText) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Need 'card' and 'text'" }) };
  if (pdfText.length < 40) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: "Couldn't read enough text from that PDF — it may be a scan/image. Try a text-based PDF." }) };

  const cardKey = cardName.toLowerCase().replace(/\s+/g, " ").trim();

  try {
    const raw = await groqExtract(pdfText);
    const effDateStr = raw.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.effectiveDate) ? raw.effectiveDate : null;

    // Version check against stored shared row
    const stored = await getStoredVersion(cardKey);
    if (stored && stored.effective_date && effDateStr) {
      if (new Date(effDateStr) < new Date(stored.effective_date)) {
        return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({
          accepted: false,
          reason: "older",
          message: `A newer reward structure is already on file (effective ${stored.effective_date}). Your document is dated ${effDateStr}, so it was not applied.`,
          storedDate: stored.effective_date, yourDate: effDateStr
        }) };
      }
    }

    const extracted = normalizeCard(raw);
    // Update the SHARED cache for everyone with this card
    await saveVersion(cardKey, extracted, effDateStr, userId);

    return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({
      accepted: true,
      updatedGlobally: true,
      effectiveDate: effDateStr,
      noDateWarning: !effDateStr,
      card: extracted
    }) };
  } catch (e) {
    return { statusCode: 502, headers: JSON_HEADERS, body: JSON.stringify({ error: String(e.message || e) }) };
  }
};
