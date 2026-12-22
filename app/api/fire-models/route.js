import {
  buildHindcastSnapshot,
  calculateHazardForFire,
  predictSingleFireEvent,
} from "@/lib/fire-models";
import { getSpatialContextForCountry } from "@/lib/hotspots";

export async function POST(request) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const {
    country: rawCountry,
    date,
    dayRange,
    fire_event: fireEvent,
    context_detections: providedContext = [],
    include_hazard: includeHazard = true,
    include_prediction: includePrediction = false,
    use_hindcast_snapshot: useHindcastSnapshot = false,
    data_source: dataSource = "NRT",
  } = payload || {};

  if (!fireEvent || !fireEvent.fire) {
    return Response.json({ error: "fire_event with fire summary is required" }, { status: 400 });
  }

  const iso3 =
    typeof rawCountry === "string" && /^[A-Z]{3}$/i.test(rawCountry.trim())
      ? rawCountry.trim().toUpperCase()
      : null;

  let predictionTarget = fireEvent;
  if (useHindcastSnapshot || fireEvent.is_past) {
    if (fireEvent.hindcast?.earlyFireEvent?.fire) {
      predictionTarget = fireEvent.hindcast.earlyFireEvent;
    } else {
      const rebuilt = buildHindcastSnapshot(fireEvent, { includeEarlyEvent: true });
      if (rebuilt?.earlyFireEvent?.fire) {
        predictionTarget = rebuilt.earlyFireEvent;
      }
    }
  }

  // Build <=10km spatially-filtered 14-day context_detections on the server when not provided
  // so single-fire /predict_event matches /predict_all accuracy (full 14d age_nearby_h & 7d density).
  let contextDetections = Array.isArray(providedContext) ? providedContext : [];
  if (includePrediction && !contextDetections.length && iso3) {
    contextDetections = await getSpatialContextForCountry(iso3, predictionTarget, {
      date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
      dayRange: dayRange ? Number(dayRange) : undefined,
    }).catch(() => []);
  }

  try {
    const [hazard, predictionGeoJson] = await Promise.all([
      includeHazard ? calculateHazardForFire(fireEvent).catch(() => null) : null,
      includePrediction
        ? predictSingleFireEvent(predictionTarget, contextDetections, { dataSource }).catch(() => null)
        : null,
    ]);

    let prediction = null;
    if (predictionGeoJson?.features) {
      const footprintFeature = predictionGeoJson.features.find(
        (f) => f?.properties?.role === "predicted_footprint",
      );
      prediction = footprintFeature?.properties ?? null;
    }

    return Response.json({
      hazard,
      prediction,
      predictionGeoJson,
    });
  } catch (error) {
    console.error("Fire models request failed:", error instanceof Error ? error.message : error);
    return Response.json({ error: "Fire model service unavailable" }, { status: 502 });
  }
}
