// Daybook — AI meal estimate (Supabase Edge Function, Deno).
//
// POST { title, portion?, meal?, notes?, image?: { data: <base64>, media_type } }
//   with the signed-in user's session:  Authorization: Bearer <access token>,  apikey: <publishable key>
// → 200 { calories, protein, carbs, fat, quality, confidence, portion, breakdown }
//
// Secrets (Supabase → Edge Functions → Secrets):
//   ANTHROPIC_API_KEY  required — your Claude API key (never sent to the browser)
//   ALLOWED_EMAILS     optional — comma-separated list; when set, only these accounts may use AI estimates
// Deploy with "Verify JWT" switched OFF: the function checks the session itself (works with the new API keys).

import Anthropic from "npm:@anthropic-ai/sdk";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const MODEL = "claude-opus-5-5";
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

const SCHEMA = {
  type: "object",
  properties: {
    calories: { type: "integer", description: "Total energy for the whole portion, kcal" },
    protein: { type: "number", description: "Grams of protein for the whole portion" },
    carbs: { type: "number", description: "Grams of carbohydrate for the whole portion" },
    fat: { type: "number", description: "Grams of fat for the whole portion" },
    quality: { type: "string", enum: ["great", "ok", "poor"], description: "How healthy the meal is overall" },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    portion: { type: "string", description: "The portion you assumed, short, e.g. '2 rotis + 1 bowl dal (~350 g)'" },
    breakdown: { type: "string", description: "One short line splitting the estimate by item, e.g. 'Roti ×2 ≈ 240 kcal · Dal ≈ 180 kcal'" },
  },
  required: ["calories", "protein", "carbs", "fat", "quality", "confidence", "portion", "breakdown"],
  additionalProperties: false,
};

const SYSTEM = `You estimate the nutrition of a meal someone logged in their food journal.
Use standard nutrition-database values (IFCT for Indian dishes, USDA otherwise) and typical home or restaurant recipes, including cooking oil and ghee that a usual preparation would add.
Estimate for the WHOLE portion described. When the portion is missing or vague, assume one typical single serving for that meal and say what you assumed in "portion".
Quantities like "2 roti", "1 bowl", "250 g", "a plate", "half" refer to the item next to them. If a photo is attached, use it to judge the items and portion size; the text wins where they disagree.
Quality: "great" = mostly whole foods, good protein or fibre, moderate oil and sugar; "poor" = fried, very sugary or ultra-processed; otherwise "ok".
Round calories to the nearest 5 and grams to whole numbers. Be realistic rather than optimistic. Keep "portion" and "breakdown" under 120 characters each.`;

const client = new Anthropic(); // reads ANTHROPIC_API_KEY

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // --- who is asking? (only signed-in Daybook users)
  const authHeader = req.headers.get("Authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!authHeader.startsWith("Bearer ")) return json({ error: "Sign in to use AI estimates." }, 401);
  const userRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: authHeader, apikey },
  });
  if (!userRes.ok) return json({ error: "Your sign-in expired. Please sign in again." }, 401);
  const user = await userRes.json();
  const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length && !allowed.includes(String(user.email ?? "").toLowerCase())) {
    return json({ error: "AI estimates aren't switched on for this account." }, 403);
  }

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
  const hasImage = !!(image && typeof image.data === "string" && image.data.length < 2_800_000 &&
    IMAGE_TYPES.includes(image.media_type as ImageType));
  if (!title && !hasImage) return json({ error: "Describe the meal or add a photo first." }, 400);

  const lines = [
    `Meal: ${title || "(see photo)"}`,
    `Portion / quantity: ${portion || "not given"}`,
    meal ? `Meal slot: ${meal}` : "",
    notes ? `Notes: ${notes}` : "",
  ].filter(Boolean).join("\n");

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (hasImage) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: image!.media_type as ImageType, data: image!.data! },
    });
  }
  content.push({ type: "text", text: lines });

  // --- ask Claude
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason === "refusal") return json({ error: "Couldn't estimate this meal." }, 422);
    if (response.stop_reason === "max_tokens") return json({ error: "The estimate was cut off. Try again." }, 502);
    const text = response.content.find((b) => b.type === "text");
    if (!text || text.type !== "text") return json({ error: "No estimate returned. Try again." }, 502);
    const out = JSON.parse(text.text);
    return json(out);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("Anthropic auth failed — check the ANTHROPIC_API_KEY secret");
      return json({ error: "The AI key isn't set up correctly (ANTHROPIC_API_KEY)." }, 500);
    }
    if (err instanceof Anthropic.RateLimitError) return json({ error: "Too many estimates right now. Try again in a minute." }, 429);
    if (err instanceof Anthropic.BadRequestError) {
      console.error("Anthropic bad request", err.message);
      return json({ error: "The AI couldn't read that request (try without the photo)." }, 400);
    }
    if (err instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${err.status}`, err.message);
      return json({ error: "The AI service is busy. Try again shortly." }, 502);
    }
    console.error("estimate-food failed", err);
    return json({ error: "Something went wrong. Try again." }, 500);
  }
});
