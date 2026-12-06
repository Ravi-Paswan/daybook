// Daybook — AI meal estimate (Supabase Edge Function, Deno) using Google Gemini (free tier).
//
// POST { title, portion?, meal?, notes?, image?: { data: <base64>, media_type } }
//   with the signed-in user's session:  Authorization: Bearer <access token>,  apikey: <publishable key>
// → 200 { title, calories, protein, carbs, fat, sugar, quality, confidence, portion, breakdown }   (422 when a photo shows no food)
//
// Secrets (Supabase → Edge Functions → Secrets):
//   GEMINI_API_KEY     required — free key from https://aistudio.google.com/apikey (never sent to the browser)
//   ALLOWED_EMAILS     optional — comma-separated; when set, only these accounts may use AI estimates
//   GEMINI_MODEL       optional — defaults to gemini-3.8-flash (falls back to gemini-3.5-flash-lite when busy)
// Deploy with JWT verification switched OFF: the function checks the session itself (works with the new API keys).
// Note: on Gemini's free tier, Google may use submitted content (meal text/photos) to improve its products.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PRIMARY = Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash";
const FALLBACK = "gemini-3.5-flash-lite";
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

const SCHEMA = {
  type: "object",
  properties: {
    is_food: { type: "boolean", description: "false only when the photo clearly shows no food or drink" },
    title: { type: "string", description: "Short everyday name of the meal, e.g. 'Dal rice with salad' (max 60 characters)" },
    calories: { type: "integer", description: "Total energy for the whole portion, kcal" },
    protein: { type: "number", description: "Grams of protein for the whole portion" },
    carbs: { type: "number", description: "Grams of carbohydrate for the whole portion" },
    fat: { type: "number", description: "Grams of fat for the whole portion" },
    sugar: { type: "number", description: "Grams of total sugars (natural + added) for the whole portion; part of carbs" },
    quality: { type: "string", enum: ["great", "ok", "poor"], description: "How healthy the meal is overall" },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    portion: { type: "string", description: "The portion you assumed, short, e.g. '2 rotis + 1 bowl dal (~350 g)'" },
    breakdown: { type: "string", description: "One short line splitting the estimate by item, e.g. 'Roti x2 ≈ 240 kcal · Dal ≈ 180 kcal'" },
  },
  required: ["is_food", "title", "calories", "protein", "carbs", "fat", "sugar", "quality", "confidence", "portion", "breakdown"],
};

const INSTRUCTIONS = `You estimate the nutrition of a meal someone logged in their food journal.
Use standard nutrition-database values (IFCT for Indian dishes, USDA otherwise) and typical home or restaurant recipes, including cooking oil and ghee that a usual preparation would add.
Estimate for the WHOLE portion described. When the portion is missing or vague, assume one typical single serving for that meal and say what you assumed in "portion".
Quantities like "2 roti", "1 bowl", "250 g", "a plate", "half" refer to the item next to them. If a photo is attached, use it to judge the items and portion size; the text wins where they disagree.
Quality: "great" = mostly whole foods, good protein or fibre, moderate oil and sugar; "poor" = fried, very sugary or ultra-processed; otherwise "ok".
Round calories to the nearest 5 and grams to whole numbers. Be realistic rather than optimistic. Keep "portion" and "breakdown" under 120 characters each.
With only a photo, identify every item on the plate, judge the portion from the plate, bowl, cutlery and hand sizes, and name the meal in "title" the way a person would log it (e.g. "Chicken biryani with raita"). When a meal name was typed, keep it as the title (you may fix spelling).
If the photo clearly shows no food or drink, set is_food to false and the numbers to 0.
Reply with ONLY a JSON object with exactly these keys: is_food (boolean), title (string, max 60 characters), calories (integer kcal), protein, carbs, fat, sugar (grams; sugar = total sugars and never more than carbs), quality ("great"|"ok"|"poor"), confidence ("low"|"medium"|"high"), portion (string), breakdown (string).`;

class GeminiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

async function callGemini(model: string, parts: unknown[], useSchema: boolean, key: string) {
  const generationConfig: Record<string, unknown> = {
    responseMimeType: "application/json",
    temperature: 0.2,
    thinkingConfig: { thinkingLevel: "low" },
  };
  if (useSchema) generationConfig.responseJsonSchema = SCHEMA;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contents: [{ role: "user", parts }],
      generationConfig,
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new GeminiError(body?.error?.message || `Gemini error ${res.status}`, res.status);
  const cand = body?.candidates?.[0];
  const text = (cand?.content?.parts ?? []).filter((p: { text?: string; thought?: boolean }) => p.text && !p.thought).map((p: { text: string }) => p.text).join("");
  if (!text) throw new GeminiError(cand?.finishReason === "SAFETY" ? "Couldn't estimate this meal." : "No estimate returned.", 502);
  return text;
}

/** Tries the primary model with a JSON schema; on a rejected schema retries without it; when busy uses the fallback model. */
async function estimate(parts: unknown[], key: string) {
  let lastErr: unknown;
  for (const model of [PRIMARY, FALLBACK]) {
    for (const useSchema of [true, false]) {
      try {
        return await callGemini(model, parts, useSchema, key);
      } catch (err) {
        lastErr = err;
        if (!(err instanceof GeminiError)) throw err;
        if (err.status === 400 && useSchema) continue; // schema/field not accepted → plain JSON mode
        if (err.status === 429 || err.status === 404 || err.status >= 500) break; // busy / unknown model → next model
        throw err;
      }
    }
  }
  throw lastErr;
}

function extractJson(text: string) {
  const s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("Unreadable estimate");
  }
}

/** Total sugars in grams, never more than the carbs it is part of. */
function sugarOf(r: Record<string, unknown>) {
  const s = Number(r.sugar);
  const c = Number(r.carbs);
  if (!Number.isFinite(s) || s < 0 || s > 4000) return null;
  return Math.round(Number.isFinite(c) && c >= 0 ? Math.min(s, c) : s);
}

function clean(r: Record<string, unknown>) {
  const n = (v: unknown, max: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 && x <= max ? Math.round(x) : null;
  };
  const pick = (v: unknown, allowed: string[], d: string) => (allowed.includes(String(v)) ? String(v) : d);
  return {
    is_food: r.is_food !== false,
    title: String(r.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
    calories: n(r.calories, 20000),
    protein: n(r.protein, 2000),
    carbs: n(r.carbs, 4000),
    fat: n(r.fat, 2000),
    sugar: sugarOf(r),
    quality: pick(r.quality, ["great", "ok", "poor"], "ok"),
    confidence: pick(r.confidence, ["low", "medium", "high"], "medium"),
    portion: String(r.portion ?? "").slice(0, 160),
    breakdown: String(r.breakdown ?? "").slice(0, 200),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // --- who is asking? (only signed-in Daybook users)
  const authHeader = req.headers.get("Authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!authHeader.startsWith("Bearer ")) return json({ error: "Sign in to use AI estimates." }, 401);
  const userRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: authHeader, apikey } });
  if (!userRes.ok) return json({ error: "Your sign-in expired. Please sign in again." }, 401);
  const user = await userRes.json();
  const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(user.email ?? "").toLowerCase())) {
    return json({ error: "AI estimates aren't switched on for this account." }, 403);
  }
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "The AI key isn't set up yet (GEMINI_API_KEY)." }, 500);

  // --- input
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }
  const clip = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
  const title = clip(body.title, 200);
  const portion = clip(body.portion, 200);
  const meal = clip(body.meal, 20);
  const notes = clip(body.notes, 300);
  const image = body.image as { data?: string; media_type?: string } | undefined;
  const hasImage = !!(image && typeof image.data === "string" && image.data.length < 2_800_000 && IMAGE_TYPES.includes(String(image.media_type)));
  if (!title && !hasImage) return json({ error: "Describe the meal or add a photo first." }, 400);

  const text = [
    `Meal: ${title || "(see photo)"}`,
    `Portion / quantity: ${portion || "not given"}`,
    meal ? `Meal slot: ${meal}` : "",
    notes ? `Notes: ${notes}` : "",
  ].filter(Boolean).join("\n");
  const parts: unknown[] = [];
  if (hasImage) parts.push({ inlineData: { mimeType: image!.media_type, data: image!.data } });
  parts.push({ text });

  try {
    const out = clean(extractJson(await estimate(parts, key)));
    if (hasImage && !out.is_food) return json({ error: "That photo doesn’t look like food. Try another photo, or type the meal." }, 422);
    if (out.calories === null) return json({ error: "Couldn't estimate this meal. Try describing it differently." }, 422);
    return json(out);
  } catch (err) {
    if (err instanceof GeminiError) {
      console.error(`Gemini ${err.status}: ${err.message}`);
      if (err.status === 429) return json({ error: "Daily free AI limit reached. Try again later." }, 429);
      if (err.status === 400 && /api key/i.test(err.message)) return json({ error: "The AI key isn't valid (GEMINI_API_KEY)." }, 500);
      if (err.status === 403) return json({ error: "The AI key isn't allowed to use Gemini (GEMINI_API_KEY)." }, 500);
      return json({ error: err.status >= 500 ? "The AI service is busy. Try again shortly." : err.message }, 502);
    }
    console.error("estimate-food failed", err);
    return json({ error: "Couldn't read the AI's answer. Try again." }, 502);
  }
});
