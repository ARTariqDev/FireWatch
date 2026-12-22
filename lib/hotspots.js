import { cacheLife, cacheTag } from "next/cache";
import {
  TRACKER_SOURCES,
  fetchDetections14Days,
  fetchDetectionsFast,
  thinToGrid,
} from "./firms";
import { findCountry, isInsideCountry, queryBbox } from "./countries";
import { harmonizeHotspotsWithDiagnostics, isCrossSensorConsistent } from "./harmonization";
import { buildHarmonizationReport } from "./statistical-harmonization";
import {
  attachViirsModelsToCombined,
  buildContextDetectionsFromRaw,
  buildSpatialContextDetections,
  buildViirsModelBundle,
  detectionsToPoints,
  filterRecent12Hours,
  isWithinPakistanBox,
  localTrackerFallback,
  parseUtcMs,
  trackFiresWithBackend,
} from "./fire-models";

const INSIDE_LIMIT = 4000;
const POINTS_14D_LIMIT = 12000;
const DEFAULT_TRACKER_DAYS = 14;
const FAST_STAGE_DAYS = 3;
const AZURE_TRACKER_DAYS = 7;
const DISPLAY_WINDOW_HOURS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

export const countryHotspotTag = (iso3, date = "") =>
  `country-hotspots-${iso3}${date ? `-${date}` : ""}`;

function detectionTimeMs(det, fallbackMs) {
  const fromIso = parseUtcMs(det?.acq_datetime_utc);
  if (Number.isFinite(fromIso)) return fromIso;
  if (det?._acquired && Number.isFinite(det._acquired)) return det._acquired;
  if (det?.acq_date && det?.acq_time !== undefined && det?.acq_time !== null) {
    const hhmm = String(det.acq_time).padStart(4, "0");
    const parsed = Date.parse(`${det.acq_date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function buildCoordGrid(detectionCoords, cellDeg = 0.02) {
  const grid = new Map();
  for (const item of detectionCoords) {
    const key = `${Math.floor(item.lon / cellDeg)}:${Math.floor(item.lat / cellDeg)}`;
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(item);
  }
  return { grid, cellDeg };
}

function findNearestFireId(lon, lat, coordIndex, maxDeg = 0.02) {
  const { grid, cellDeg } = coordIndex;
  const gx = Math.floor(lon / cellDeg);
  const gy = Math.floor(lat / cellDeg);
  const maxDistSq = maxDeg * maxDeg;
  let bestId = null;
  let bestDistSq = maxDistSq;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = grid.get(`${gx + dx}:${gy + dy}`);
      if (!bucket) continue;
      for (const item of bucket) {
        const dLon = item.lon - lon;
        const dLat = item.lat - lat;
        if (Math.abs(dLon) > maxDeg || Math.abs(dLat) > maxDeg) continue;
        const distSq = dLon * dLon + dLat * dLat;
        if (distSq <= bestDistSq) {
          bestDistSq = distSq;
          bestId = item.fireId;
        }
      }
    }
  }
  return bestId;
}

function mergePointWindows(recentPoints, fullPoints, limit) {
  const seen = new Set();
  const merged = [];
  for (const pt of recentPoints) {
    const key = `${pt[3]}:${pt[5]}:${Number(pt[0]).toFixed(4)}:${Number(pt[1]).toFixed(4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(pt);
    }
  }
  for (const pt of fullPoints) {
    if (merged.length >= limit) break;
    const key = `${pt[3]}:${pt[5]}:${Number(pt[0]).toFixed(4)}:${Number(pt[1]).toFixed(4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(pt);
    }
  }
  return merged;
}

function buildCombinedHarmonizedPoints(allFireEvents, insideItems, cutoffRecentMs, windowEnd) {
  const rawRows = [];
  const fireIdByKey = new Map();
  const fireIdByCoord = new Map();
  const detectionCoords = [];

  for (const event of allFireEvents) {
    const fireId = event?.fire?.fire_final ?? null;
    if (fireId === null || fireId === undefined) continue;
    for (const det of event?.detections || []) {
      const lon = Number(det.lon ?? det.longitude);
      const lat = Number(det.lat ?? det.latitude);
      const satId = String(det.satellite_id || det.sat || det.instrument || "").toUpperCase();
      const isModis =
        String(det.instrument || "").toUpperCase() === "MODIS" || satId.startsWith("MODIS");
      const sensor = isModis ? 0 : 1;
      const acquired = detectionTimeMs(det, windowEnd);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const coordKey = `${sensor}:${lon.toFixed(4)}:${lat.toFixed(4)}`;
      if (Number.isFinite(acquired)) {
        fireIdByKey.set(`${coordKey}:${acquired}`, fireId);
      }
      fireIdByCoord.set(coordKey, fireId);
      detectionCoords.push({ lon, lat, fireId });
    }
  }

  const coordIndex = buildCoordGrid(detectionCoords, 0.02);

  for (const item of insideItems) {
    const row = item?.row;
    if (!Array.isArray(row) || row.length < 5) continue;
    const [lon, lat, frp, sensor, acquired, conf = null, sat = null, , scan = null, track = null] = row;
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || !Number.isFinite(acquired)) continue;
    const scanKm = scan ?? item?.trackerHotspot?.scan ?? null;
    const trackKm = track ?? item?.trackerHotspot?.track ?? null;
    rawRows.push([lon, lat, frp, sensor, acquired, conf, sat, scanKm, trackKm]);
  }

  const { rows: harmonized, ssotSummary } = harmonizeHotspotsWithDiagnostics(rawRows, {
    adaptiveDrift: true,
  });
  const ssotByFireId = new Map();
  const linkedAll = harmonized.map(
    ([
      lon,
      lat,
      frp,
      sensor,
      ,
      acquired,
      extinguished = null,
      evidence = 0,
      tier = 2,
      confidence = null,
      satellite = null,
      matches = [],
      meta = null,
    ]) => {
      const finalTier =
        tier === 1 || tier === 4
          ? tier
          : !isCrossSensorConsistent(sensor, confidence)
            ? 4
            : tier;
      const coordKey = `${sensor}:${Number(lon).toFixed(4)}:${Number(lat).toFixed(4)}`;
      const fireId =
        fireIdByKey.get(`${coordKey}:${acquired}`) ??
        fireIdByCoord.get(coordKey) ??
        findNearestFireId(lon, lat, coordIndex, 0.02);

      if (fireId !== null && fireId !== undefined) {
        const key = String(fireId);
        if (!ssotByFireId.has(key)) {
          ssotByFireId.set(key, {
            regimes: new Set(),
            modisCorroboratedCount: 0,
            frpRatios: [],
            scanMaxKm: 0,
          });
        }
        const entry = ssotByFireId.get(key);
        if (meta?.regime) entry.regimes.add(meta.regime);
        if (Array.isArray(matches) && matches.length > 0) {
          entry.modisCorroboratedCount += matches.length;
        }
        if (typeof meta?.frpRatio === "number" && Number.isFinite(meta.frpRatio)) {
          entry.frpRatios.push(meta.frpRatio);
        }
        if (typeof meta?.scan === "number" && meta.scan > entry.scanMaxKm) {
          entry.scanMaxKm = meta.scan;
        }
      }

      return [
        lon,
        lat,
        frp,
        sensor,
        1,
        acquired ?? windowEnd,
        extinguished,
        evidence,
        finalTier,
        confidence,
        satellite,
        matches,
        fireId,
        meta,
      ];
    },
  );

  const recent12h = thinToGrid(
    linkedAll.filter((pt) => pt[5] >= cutoffRecentMs),
    0.0001,
    INSIDE_LIMIT,
  );
  const full14d = thinToGrid(linkedAll, 0.0002, POINTS_14D_LIMIT);
  return {
    points12h: recent12h,
    points14d: mergePointWindows(recent12h, full14d, POINTS_14D_LIMIT),
    harmonizedRows: linkedAll,
    ssotSummary,
    ssotByFireId,
  };
}

function buildTabStats(points, fireEvents, metadata, generatedAt) {
  return {
    inside: points.length,
    eventsCount: fireEvents.length,
    fires14d: metadata?.n_fires_14d ?? fireEvents.length,
    pastFiresCount:
      metadata?.n_past_fires_14d ??
      Math.max(0, (metadata?.n_fires_14d ?? fireEvents.length) - fireEvents.length),
    detections14d: metadata?.n_detections_in_14d ?? points.length,
    trackedDetections14d: metadata?.n_detections_tracked_14d ?? points.length,
    modis: points.filter((row) => row[3] === 0).length,
    viirs: points.filter((row) => row[3] === 1).length,
    dual: points.filter((row) => row[8] === 1).length,
    maxFrp: Number(Math.max(0, ...points.map((row) => row[2])).toFixed(1)),
    generatedAt,
  };
}

function attachSsotContext(event, ssotByFireId, reportContext) {
  const info = ssotByFireId.get(String(event?.fire?.fire_final));
  const regimes = info ? [...info.regimes] : [];
  const primaryRegime = regimes.includes("coincident_dual")
    ? "coincident_dual"
    : regimes.includes("diurnal_bridged")
      ? "diurnal_bridged"
      : regimes.includes("sub_resolution_viirs")
        ? "sub_resolution_viirs"
        : regimes.includes("modis_gap_fill")
          ? "modis_gap_fill"
          : regimes[0] || null;
  const meanFrpRatio = info?.frpRatios?.length
    ? Number(
        (info.frpRatios.reduce((s, v) => s + v, 0) / info.frpRatios.length).toFixed(2),
      )
    : null;
  return {
    ...event,
    context: reportContext,
    ...(info
      ? {
          ssot: {
            primaryRegime,
            regimes,
            modisCorroboratedCount: info.modisCorroboratedCount,
            frpRatio: meanFrpRatio,
            scanMaxKm: info.scanMaxKm ? Number(info.scanMaxKm.toFixed(2)) : null,
          },
        }
      : {}),
  };
}

// Cached single-round-trip 3-day FIRMS fetch for Stage 1 fast rendering.
async function getCachedFirmsFast(iso3, date = "") {
  "use cache";
  cacheLife({ stale: 300, revalidate: 900, expire: 1800 });
  cacheTag(countryHotspotTag(iso3, date));

  const country = findCountry(iso3);
  if (!country) return null;
  const box = queryBbox(country).join(",");
  const isHistorical = Boolean(date);
  const windowStart = isHistorical ? Date.parse(`${date}T00:00:00Z`) : -Infinity;
  const windowEnd = isHistorical ? windowStart + FAST_STAGE_DAYS * DAY_MS : Infinity;

  const perSource = await Promise.all(
    TRACKER_SOURCES.map((source) => {
      const task = fetchDetectionsFast(source, box, {
        date: date || undefined,
        dayRange: FAST_STAGE_DAYS,
        windowStart,
        windowEnd,
      });
      return source.optional ? task.catch(() => []) : task;
    }),
  );

  return perSource
    .flat()
    .filter((item) => isInsideCountry(country, item.row[0], item.row[1]));
}

// Cached 14-day FIRMS fetch shared by Stage 2 full hydration and on-demand /api/fire-models context.
export async function getCachedFirms14d(iso3, date = "", dayRange = DEFAULT_TRACKER_DAYS) {
  "use cache";
  cacheLife({ stale: 300, revalidate: 900, expire: 1800 });
  cacheTag(countryHotspotTag(iso3, date));

  const country = findCountry(iso3);
  if (!country) return null;
  const box = queryBbox(country).join(",");
  const isHistorical = Boolean(date);
  const windowStart = isHistorical ? Date.parse(`${date}T00:00:00Z`) : undefined;
  const windowEnd = isHistorical ? windowStart + dayRange * DAY_MS : Date.now();

  const perSource = await Promise.all(
    TRACKER_SOURCES.map((source) => {
      const task = fetchDetections14Days(source, box, windowEnd, {
        date: date || undefined,
        dayRange,
        ...(windowStart !== undefined ? { windowStart } : {}),
      });
      return source.optional ? task.catch(() => []) : task;
    }),
  );

  return perSource
    .flat()
    .filter((item) => isInsideCountry(country, item.row[0], item.row[1]));
}

/**
 * Returns <=10km spatially-filtered 14-day VIIRS context_detections for one clicked fire_event,
 * pulling from the cached 14-day FIRMS data so /predict_event preserves 100% of 14d age_nearby_h
 * and 7d n_det_5km_7d features without sending huge arrays from the browser.
 */
export async function getSpatialContextForCountry(iso3, targetEvent, options = {}) {
  if (!iso3 || !targetEvent?.fire) return [];
  const validDate = options?.date || "";
  const dayRange = Number(options?.dayRange) || DEFAULT_TRACKER_DAYS;
  const insideItems = await getCachedFirms14d(iso3, validDate, dayRange).catch(() => null);
  if (!insideItems || !insideItems.length) return [];
  const viirsItems = insideItems.filter((item) => item?.trackerHotspot?._sensor === 1);
  const rawContext = buildContextDetectionsFromRaw(viirsItems);
  return buildSpatialContextDetections(rawContext, [targetEvent], options.radiusKm ?? 10);
}

function mergeOlderLocalPastEvents(azureRun, olderLocalRun) {
  if (!olderLocalRun?.fire_events?.length) return azureRun;
  const maxAzureId = (azureRun.fire_events || []).reduce(
    (max, ev) => Math.max(max, Number(ev?.fire?.fire_final) || 0),
    0,
  );
  const offset = Math.max(100000, maxAzureId + 1000);
  const shiftedEvents = olderLocalRun.fire_events.map((ev, idx) => {
    const nextId = offset + idx + 1;
    return {
      ...ev,
      fire: { ...ev.fire, fire_final: nextId },
      detections: (ev.detections || []).map((d) => ({ ...d, fire_final: nextId })),
    };
  });
  const shiftedFeatures = (olderLocalRun.geojson?.features || []).map((f, idx) => {
    const nextId = offset + idx + 1;
    return {
      ...f,
      id: nextId,
      properties: { ...f.properties, fire_final: nextId },
    };
  });
  return {
    geojson: {
      type: "FeatureCollection",
      features: [...(azureRun.geojson?.features || []), ...shiftedFeatures],
      metadata: {
        ...(azureRun.geojson?.metadata || {}),
        n_fires: (azureRun.fire_events?.length || 0) + shiftedEvents.length,
        n_detections_in:
          (azureRun.geojson?.metadata?.n_detections_in || 0) +
          (olderLocalRun.geojson?.metadata?.n_detections_in || 0),
        n_detections_tracked:
          (azureRun.geojson?.metadata?.n_detections_tracked || 0) +
          (olderLocalRun.geojson?.metadata?.n_detections_tracked || 0),
      },
    },
    fire_events: [...(azureRun.fire_events || []), ...shiftedEvents],
  };
}

function assembleHotspotsResponse({
  iso3,
  country,
  stage,
  modelsPending,
  insideItems,
  referenceEndMs,
  cutoffRecentMs,
  combinedTrack14d,
  combinedEnriched,
  viirsEnriched,
  viirsRecentMetadata,
  modisRecent,
}) {
  const combinedPoints = buildCombinedHarmonizedPoints(
    [...(combinedEnriched.recentFireEvents || []), ...(combinedEnriched.pastFireEvents || [])],
    insideItems,
    cutoffRecentMs,
    referenceEndMs,
  );
  const harmonizationReport = buildHarmonizationReport(
    insideItems,
    combinedTrack14d,
    combinedPoints.ssotSummary,
    combinedPoints.harmonizedRows,
    iso3,
  );

  const combinedEventsWithContext = (combinedEnriched.recentFireEvents || []).map((ev) =>
    attachSsotContext(ev, combinedPoints.ssotByFireId, harmonizationReport.context),
  );
  const combinedPastEventsWithContext = (combinedEnriched.pastFireEvents || []).map((ev) =>
    attachSsotContext(ev, combinedPoints.ssotByFireId, harmonizationReport.context),
  );
  const viirsEventsWithContext = (viirsEnriched.fire_events || []).map((event) => ({
    ...event,
    context: harmonizationReport.context,
  }));
  const viirsPastEventsWithContext = (viirsEnriched.past_fire_events || []).map((event) => ({
    ...event,
    context: harmonizationReport.context,
  }));

  const viirsPoints12h = thinToGrid(
    detectionsToPoints(viirsEventsWithContext),
    0.0001,
    INSIDE_LIMIT,
  );
  const viirsPoints14d = mergePointWindows(
    viirsPoints12h,
    thinToGrid(
      detectionsToPoints([...viirsEventsWithContext, ...viirsPastEventsWithContext]),
      0.0002,
      POINTS_14D_LIMIT,
    ),
    POINTS_14D_LIMIT,
  );
  const modisPoints12h = thinToGrid(
    detectionsToPoints(modisRecent.recentFireEvents),
    0.0001,
    INSIDE_LIMIT,
  );
  const modisPoints14d = mergePointWindows(
    modisPoints12h,
    thinToGrid(
      detectionsToPoints([
        ...(modisRecent.recentFireEvents || []),
        ...(modisRecent.pastFireEvents || []),
      ]),
      0.0002,
      POINTS_14D_LIMIT,
    ),
    POINTS_14D_LIMIT,
  );

  const generatedAt = new Date().toISOString();
  const combinedStats = buildTabStats(
    combinedPoints.points12h,
    combinedEventsWithContext,
    combinedEnriched.metadata,
    generatedAt,
  );
  const viirsStats = buildTabStats(
    viirsPoints12h,
    viirsEventsWithContext,
    viirsRecentMetadata,
    generatedAt,
  );
  const modisStats = buildTabStats(
    modisPoints12h,
    modisRecent.recentFireEvents,
    modisRecent.metadata,
    generatedAt,
  );

  // Deduplicated payload: `tabs` is canonical; top-level carries lightweight country/stats/points/harmonization
  // without serializing combined fire_events & GeoJSON twice.
  return {
    stage,
    modelsPending,
    country: { iso3, name: country.name, bbox: country.focusBbox, geometry: country.geometry },
    stats: combinedStats,
    points: combinedPoints.points12h,
    harmonization: harmonizationReport,
    tabs: {
      combined: {
        id: "combined",
        label: "MODIS + VIIRS",
        stats: combinedStats,
        points: combinedPoints.points12h,
        points14d: combinedPoints.points14d,
        geojson: combinedEnriched.recentGeoJson,
        all_geojson: combinedEnriched.allGeoJson,
        fire_events: combinedEventsWithContext,
        past_fire_events: combinedPastEventsWithContext,
        metadata: combinedEnriched.metadata,
      },
      viirs: {
        id: "viirs",
        label: "VIIRS",
        stats: viirsStats,
        points: viirsPoints12h,
        points14d: viirsPoints14d,
        geojson: viirsEnriched.geojson,
        all_geojson: viirsEnriched.allGeoJson,
        fire_events: viirsEventsWithContext,
        past_fire_events: viirsPastEventsWithContext,
        predictionsGeoJson: viirsEnriched.predictionsGeoJson,
        pastPredictionsGeoJson: viirsEnriched.pastPredictionsGeoJson,
        modelSummary: viirsEnriched.modelSummary,
        metadata: viirsRecentMetadata,
      },
      modis: {
        id: "modis",
        label: "MODIS",
        stats: modisStats,
        points: modisPoints12h,
        points14d: modisPoints14d,
        geojson: modisRecent.recentGeoJson,
        all_geojson: modisRecent.allGeoJson,
        fire_events: modisRecent.recentFireEvents,
        past_fire_events: modisRecent.pastFireEvents,
        metadata: modisRecent.metadata,
      },
    },
  };
}

/**
 * Stage 1 (Fast): Single-round-trip 3-day FIRMS fetch + local SSOT harmonization + fast spatial-hashed
 * local tracking. Zero Azure calls so live hotspots paint on the map in ~1-3s.
 */
export async function getCountryHotspotsFast(iso3, options = {}) {
  "use cache";
  cacheLife({ stale: 300, revalidate: 900, expire: 1800 });
  cacheTag(countryHotspotTag(iso3, options?.date || ""));

  const country = findCountry(iso3);
  if (!country) return null;

  const validDate = options?.date || "";
  const insideItems = (await getCachedFirmsFast(iso3, validDate)) || [];

  let maxItemMs = 0;
  for (const item of insideItems) {
    const acq = Number(item?.trackerHotspot?._acquired ?? item?.row?.[4]);
    if (Number.isFinite(acq) && acq > maxItemMs) maxItemMs = acq;
  }
  const referenceEndMs = maxItemMs > 0 ? maxItemMs : Date.now();
  const cutoffRecentMs = referenceEndMs - DISPLAY_WINDOW_HOURS * 60 * 60 * 1000;

  const combinedHotspots = insideItems.map((item) => item.trackerHotspot);
  const viirsHotspots = insideItems
    .filter((item) => item.trackerHotspot._sensor === 1)
    .map((item) => item.trackerHotspot);
  const modisHotspots = insideItems
    .filter((item) => item.trackerHotspot._sensor === 0)
    .map((item) => item.trackerHotspot);

  const combinedTrack = localTrackerFallback(combinedHotspots);
  const viirsTrack = localTrackerFallback(viirsHotspots);
  const modisTrack = localTrackerFallback(modisHotspots);

  const combinedRecent = filterRecent12Hours(combinedTrack, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });
  const viirsRecent = filterRecent12Hours(viirsTrack, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });
  const modisRecent = filterRecent12Hours(modisTrack, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });

  const modelsPending = isWithinPakistanBox(queryBbox(country));
  const emptyPreds = { type: "FeatureCollection", features: [], metadata: { status: "pending", n_events: 0 } };
  const viirsStub = {
    fire_events: viirsRecent.recentFireEvents,
    past_fire_events: viirsRecent.pastFireEvents,
    geojson: viirsRecent.recentGeoJson,
    allGeoJson: viirsRecent.allGeoJson,
    predictionsGeoJson: emptyPreds,
    pastPredictionsGeoJson: emptyPreds,
    modelSummary: {
      predictedCount: 0,
      autoPredictedCount: 0,
      autoPredictedIds: [],
      topPredictLimit: 10,
      hazardEvaluatedCount: 0,
      totalRecentFires: viirsRecent.recentFireEvents.length,
      expandingCount: 0,
      highHazardCount: 0,
      maxHazardScore: 0,
      maxHazardRating: null,
      avgPersistenceProb: 0,
      maxPersistenceProb: 0,
      totalProjectedAddAreaKm2: 0,
      predictionStatus: modelsPending ? "pending" : "out_of_region",
      predictionReasonCode: modelsPending ? null : "OUT_OF_REGION",
      modelVersion: "2.0.0",
    },
  };

  return assembleHotspotsResponse({
    iso3,
    country,
    stage: "fast",
    modelsPending,
    insideItems,
    referenceEndMs,
    cutoffRecentMs,
    combinedTrack14d: combinedTrack,
    combinedEnriched: combinedRecent,
    viirsEnriched: viirsStub,
    viirsRecentMetadata: viirsRecent.metadata,
    modisRecent,
  });
}

/**
 * Stage 2 (Full): 14-day FIRMS + full SSOT calendar + (for Pakistan) 7-day Azure tracking
 * (Combined + VIIRS only; MODIS tracked locally), batch hazard for ALL recent VIIRS fires,
 * and spatially-filtered (<=10 km, 14-day) ML predictions for the top 10 most hazardous fires.
 * Non-Pakistan countries run 100% locally with zero Azure calls.
 */
export async function getCountryHotspots(iso3, options = {}) {
  "use cache";
  cacheLife({ stale: 300, revalidate: 900, expire: 1800 });
  cacheTag(countryHotspotTag(iso3, options?.date || ""));

  const country = findCountry(iso3);
  if (!country) return null;

  const isHistorical = Boolean(options?.date);
  const dayRange = Number(options?.dayRange) || DEFAULT_TRACKER_DAYS;
  const insideItems = (await getCachedFirms14d(iso3, options?.date || "", dayRange)) || [];

  let maxItemMs = 0;
  for (const item of insideItems) {
    const acq = Number(item?.trackerHotspot?._acquired ?? item?.row?.[4]);
    if (Number.isFinite(acq) && acq > maxItemMs) maxItemMs = acq;
  }
  const referenceEndMs = maxItemMs > 0 ? maxItemMs : (options?.windowEnd ?? Date.now());
  const cutoffRecentMs = referenceEndMs - DISPLAY_WINDOW_HOURS * 60 * 60 * 1000;
  const azureTrackCutoffMs = referenceEndMs - AZURE_TRACKER_DAYS * DAY_MS;

  const combinedHotspots14d = insideItems.map((item) => item.trackerHotspot);
  const viirsItems14d = insideItems.filter((item) => item.trackerHotspot._sensor === 1);
  const viirsHotspots14d = viirsItems14d.map((item) => item.trackerHotspot);
  const modisHotspots14d = insideItems
    .filter((item) => item.trackerHotspot._sensor === 0)
    .map((item) => item.trackerHotspot);

  const useAzureModels = isWithinPakistanBox(queryBbox(country));

  // MODIS has no ML or hazard models: always track locally in < 20ms.
  const modisTrack14d = localTrackerFallback(modisHotspots14d);

  let combinedTrack14d;
  let viirsTrack14d;

  if (useAzureModels) {
    const combinedRecent7d = combinedHotspots14d.filter((h) => (h._acquired ?? referenceEndMs) >= azureTrackCutoffMs);
    const combinedOlder = combinedHotspots14d.filter((h) => (h._acquired ?? referenceEndMs) < azureTrackCutoffMs);
    const viirsRecent7d = viirsHotspots14d.filter((h) => (h._acquired ?? referenceEndMs) >= azureTrackCutoffMs);
    const viirsOlder = viirsHotspots14d.filter((h) => (h._acquired ?? referenceEndMs) < azureTrackCutoffMs);

    const [combinedAzure7d, viirsAzure7d] = await Promise.all([
      trackFiresWithBackend(combinedRecent7d, "deployment"),
      trackFiresWithBackend(viirsRecent7d, "deployment"),
    ]);

    combinedTrack14d = mergeOlderLocalPastEvents(
      combinedAzure7d,
      combinedOlder.length ? localTrackerFallback(combinedOlder) : null,
    );
    viirsTrack14d = mergeOlderLocalPastEvents(
      viirsAzure7d,
      viirsOlder.length ? localTrackerFallback(viirsOlder) : null,
    );
  } else {
    combinedTrack14d = localTrackerFallback(combinedHotspots14d);
    viirsTrack14d = localTrackerFallback(viirsHotspots14d);
  }

  const combinedRecent = filterRecent12Hours(combinedTrack14d, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });
  const viirsRecent = filterRecent12Hours(viirsTrack14d, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });
  const modisRecent = filterRecent12Hours(modisTrack14d, {
    windowEnd: referenceEndMs,
    windowHours: DISPLAY_WINDOW_HOURS,
  });

  let viirsEnriched;
  let combinedEnriched;

  if (useAzureModels) {
    // Full 14-day VIIRS context_detections computed directly from raw FIRMS rows (zero accuracy loss for age_nearby_h).
    const viirsContext14d = buildContextDetectionsFromRaw(viirsItems14d);
    viirsEnriched = await buildViirsModelBundle(viirsRecent, viirsContext14d, {
      dataSource: isHistorical ? "SP" : "NRT",
    });
    combinedEnriched = attachViirsModelsToCombined(combinedRecent, viirsEnriched);
  } else {
    const emptyPreds = {
      type: "FeatureCollection",
      features: [],
      metadata: { status: "ok", reason_code: "OUT_OF_REGION", n_events: 0 },
    };
    viirsEnriched = {
      fire_events: viirsRecent.recentFireEvents,
      past_fire_events: viirsRecent.pastFireEvents,
      geojson: viirsRecent.recentGeoJson,
      allGeoJson: viirsRecent.allGeoJson,
      predictionsGeoJson: emptyPreds,
      pastPredictionsGeoJson: emptyPreds,
      modelSummary: {
        predictedCount: 0,
        autoPredictedCount: 0,
        autoPredictedIds: [],
        topPredictLimit: 10,
        hazardEvaluatedCount: 0,
        totalRecentFires: viirsRecent.recentFireEvents.length,
        expandingCount: 0,
        highHazardCount: 0,
        maxHazardScore: 0,
        maxHazardRating: null,
        avgPersistenceProb: 0,
        maxPersistenceProb: 0,
        totalProjectedAddAreaKm2: 0,
        predictionStatus: "out_of_region",
        predictionReasonCode: "OUT_OF_REGION",
        modelVersion: "2.0.0",
      },
    };
    combinedEnriched = combinedRecent;
  }

  return assembleHotspotsResponse({
    iso3,
    country,
    stage: "full",
    modelsPending: false,
    insideItems,
    referenceEndMs,
    cutoffRecentMs,
    combinedTrack14d,
    combinedEnriched,
    viirsEnriched,
    viirsRecentMetadata: viirsRecent.metadata,
    modisRecent,
  });
}
