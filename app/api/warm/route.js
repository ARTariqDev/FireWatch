import { getFireApiUrl } from "@/lib/fire-models";
import { getCountryHotspots, getCountryHotspotsFast } from "@/lib/hotspots";

// Lightweight warm-up route:
// - GET /api/warm?ping=1 : wakes Azure Container App (/health) while user is on the landing hero
// - GET /api/warm        : wakes Azure + warms PAK Stage 1 & Stage 2 Next.js cache (e.g. via Vercel Cron)
export async function GET(request) {
  const pingOnly = request.nextUrl.searchParams.get("ping") === "1";
  const country = (request.nextUrl.searchParams.get("country") || "PAK").toUpperCase();

  let azureOk = false;
  let azureMs = null;
  const started = Date.now();
  try {
    const res = await fetch(`${getFireApiUrl()}/health`, {
      signal: AbortSignal.timeout(25000),
      cache: "no-store",
    });
    azureOk = res.ok;
    azureMs = Date.now() - started;
  } catch {
    azureOk = false;
    azureMs = Date.now() - started;
  }

  if (pingOnly) {
    return Response.json(
      { ok: true, azureOk, azureMs },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const secret = process.env.CRON_SECRET;
  const auth = request.headers.get("authorization");
  if (secret && auth !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const warmStart = Date.now();
  try {
    await getCountryHotspotsFast(country);
    await getCountryHotspots(country);
    return Response.json(
      { ok: true, country, azureOk, azureMs, warmMs: Date.now() - warmStart },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return Response.json(
      {
        ok: false,
        country,
        azureOk,
        azureMs,
        error: error instanceof Error ? error.message : "Warm-up failed",
      },
      { status: 502 },
    );
  }
}
