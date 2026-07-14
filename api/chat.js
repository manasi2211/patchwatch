// Serverless proxy: keeps the Gemini API key out of the public code.
// The key lives in a Vercel environment variable, never in the repo.
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.0-flash"];

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: "GEMINI_API_KEY not configured" });

  let last = null;
  for (const model of MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(req.body),
        }
      );
      if (r.ok) return res.status(200).json(await r.json());
      last = { status: r.status, text: await r.text() };
      if (r.status === 503 && attempt === 1) {
        await new Promise((s) => setTimeout(s, 2000));
        continue;
      }
      break;
    }
  }
  return res.status(last?.status || 502).send(last?.text || "upstream failed");
}