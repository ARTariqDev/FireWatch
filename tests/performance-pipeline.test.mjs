import assert from "node:assert/strict";
import test from "node:test";
import { computePassId, EPOCH_2000_MS } from "../lib/firms.js";
import {
  buildContextDetectionsFromRaw,
  buildSpatialContextDetections,
  buildViirsModelBundle,
  calculateHazardBatch,
  isWithinPakistanBox,
  resetBatchHazardSupport,
} from "../lib/fire-models.js";
import { trackFires } from "../lib/tracker.js";

test("computePassId matches Python tracking.py epoch formula", () => {
  // 2000-01-01T00:00Z -> t_hours = 0 -> floor((0 + 6) / 12) = 0
  assert.equal(computePassId(EPOCH_2000_MS), 0);
  // 2000-01-01T06:00Z -> t_hours = 6 -> floor((6 + 6) / 12) = 1
  assert.equal(computePassId(EPOCH_2000_MS + 6 * 3600 * 1000), 1);
  // 2025-05-15T08:00Z
  const ts = Date.parse("2025-05-15T08:00:00Z");
  const expected = Math.floor(((ts - EPOCH_2000_MS) / 3600000 + 6) / 12);
  assert.equal(computePassId(ts), expected);
});

test("isWithinPakistanBox gates PAK vs non-PAK bboxes", () => {
  assert.equal(isWithinPakistanBox([60.87, 23.69, 77.84, 37.08]), true); // PAK
  assert.equal(isWithinPakistanBox([5.9, 47.2, 15.0, 55.1]), false); // DEU
  assert.equal(isWithinPakistanBox([-73.9, -33.7, -34.7, 5.2]), false); // BRA
});

test("buildSpatialContextDetections keeps all <=10km 14d points and drops distant noise", () => {
  const targetEvent = {
    fire: { fire_final: 42, lat: 31.5, lon: 74.3, last_pass: 18500 },
    detections: [{ lat: 31.5, lon: 74.3, pass_id: 18500, frp: 20 }],
  };
  const rawContext = [
    // 13 days earlier, ~2 km away -> MUST be kept for 14-day age_nearby_h
    { lat: 31.515, lon: 74.31, pass_id: 18474 },
    // 5 days earlier, ~4.5 km away -> MUST be kept for 7-day n_det_5km_7d
    { lat: 31.54, lon: 74.3, pass_id: 18490 },
    // 100 km away -> MUST be dropped
    { lat: 32.5, lon: 75.5, pass_id: 18500 },
  ];
  const filtered = buildSpatialContextDetections(rawContext, [targetEvent], 10);
  assert.equal(filtered.length, 3); // target's own det + 2 nearby dets
  assert.ok(filtered.some((d) => d.pass_id === 18474));
  assert.ok(filtered.some((d) => d.pass_id === 18490));
  assert.ok(!filtered.some((d) => d.lat === 32.5));
});

test("buildContextDetectionsFromRaw drops low-confidence VIIRS rows", () => {
  const ts = Date.parse("2025-05-15T08:00:00Z");
  const ctx = buildContextDetectionsFromRaw([
    {
      trackerHotspot: {
        latitude: 31.5,
        longitude: 74.3,
        confidence: "l",
        instrument: "VIIRS",
        _sensor: 1,
        _acquired: ts,
      },
    },
    {
      trackerHotspot: {
        latitude: 31.51,
        longitude: 74.31,
        confidence: "h",
        instrument: "VIIRS",
        _sensor: 1,
        _acquired: ts,
      },
    },
  ]);
  assert.equal(ctx.length, 1);
  assert.equal(ctx[0].lat, 31.51);
});

test("calculateHazardBatch uses batch endpoint and falls back on 404", async (t) => {
  const sampleEvents = [
    { fire: { fire_final: 1, lat: 31.5, lon: 74.3, last_pass: 18500, frp_sum: 25, n_passes: 1 } },
    { fire: { fire_final: 2, lat: 31.6, lon: 74.4, last_pass: 18500, frp_sum: 40, n_passes: 1 } },
  ];

  // Case 1: New Azure backend supports /calculate_hazard_batch
  let calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({
        hazards: {
          "1": { fire_id: 1, hazard_score: 22, hazard_rating: "Moderate" },
          "2": { fire_id: 2, hazard_score: 45, hazard_rating: "Very High" },
        },
        count: 2,
      }),
      { status: 200 },
    );
  });

  const batchResult = await calculateHazardBatch(sampleEvents);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith("/calculate_hazard_batch"));
  assert.equal(batchResult["2"].hazard_score, 45);

  // Case 2: Older Azure backend returns 404 -> graceful fallback to /calculate_hazard
  resetBatchHazardSupport();
  calls = [];
  t.mock.method(console, "warn", () => {});
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith("/calculate_hazard_batch")) {
      return new Response("Not Found", { status: 404 });
    }
    const body = JSON.parse(init.body);
    const id = body.fire_event.fire.fire_final;
    return new Response(
      JSON.stringify({ fire_id: id, hazard_score: id * 10, hazard_rating: "High" }),
      { status: 200 },
    );
  });

  const fallbackResult = await calculateHazardBatch(sampleEvents);
  assert.equal(calls[0].endsWith("/calculate_hazard_batch"), true);
  assert.equal(calls.filter((u) => u.endsWith("/calculate_hazard")).length, 2);
  assert.equal(fallbackResult["2"].hazard_score, 20);

  // Case 3: Memoization skips /calculate_hazard_batch 404 on subsequent calls
  calls = [];
  const memoizedResult = await calculateHazardBatch(sampleEvents);
  assert.equal(calls.some((u) => u.endsWith("/calculate_hazard_batch")), false);
  assert.equal(calls.filter((u) => u.endsWith("/calculate_hazard")).length, 2);
  assert.equal(memoizedResult["1"].hazard_score, 10);

  resetBatchHazardSupport();
});

test("buildViirsModelBundle scores all hazards then predicts ONLY top 10 most hazardous fires", async (t) => {
  const recentFireEvents = Array.from({ length: 15 }, (_, idx) => {
    const id = idx + 1;
    return {
      fire: {
        fire_final: id,
        lat: 30 + idx * 0.05,
        lon: 70 + idx * 0.05,
        last_pass: 18500,
        frp_sum: 10 + idx,
        area_km2: 0.28,
        n_det: 2,
        n_passes: 1,
        fire_type: "crop",
        lc_forest: 0,
        lc_shrub_grass: 0,
        lc_crop: 100,
        lc_urban: 0,
        lc_bare_other: 0,
        lc_water: 0,
      },
      detections: [{ lat: 30 + idx * 0.05, lon: 70 + idx * 0.05, pass_id: 18500, frp: 10 }],
    };
  });

  let predictedIdsSent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    if (u.endsWith("/calculate_hazard_batch")) {
      const hazards = {};
      for (const ev of body.fire_events) {
        const id = ev.fire.fire_final;
        // Make fire 15 highest hazard (score 65), fire 1 lowest (score 51)
        hazards[String(id)] = {
          fire_id: id,
          hazard_score: 50 + id,
          hazard_rating: "Very High",
        };
      }
      return new Response(JSON.stringify({ hazards, count: body.fire_events.length }), { status: 200 });
    }
    if (u.endsWith("/predict_all")) {
      predictedIdsSent = body.fire_events.map((e) => e.fire.fire_final);
      return new Response(
        JSON.stringify({
          type: "FeatureCollection",
          features: body.fire_events.map((e) => ({
            type: "Feature",
            geometry: { type: "Polygon", coordinates: [[[70, 30], [70.01, 30], [70.01, 30.01], [70, 30]]] },
            properties: {
              event_id: e.fire.fire_final,
              role: "predicted_footprint",
              persistence_probability: 0.4,
              expansion_probability: 0.1,
              prediction_status: "expansion_likely",
              predicted_additional_area_km2: 1.2,
              predicted_total_area_km2: 1.5,
            },
          })),
          metadata: { status: "ok", n_events: body.fire_events.length },
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${u}`);
  });

  const bundle = await buildViirsModelBundle(
    {
      recentFireEvents,
      pastFireEvents: [],
      recentGeoJson: { type: "FeatureCollection", features: [] },
      allGeoJson: { type: "FeatureCollection", features: [] },
    },
    [],
    { dataSource: "NRT" },
  );

  // All 15 got hazard scores; ONLY top 10 (IDs 15..6) were sent to /predict_all
  assert.equal(bundle.modelSummary.hazardEvaluatedCount, 15);
  assert.equal(bundle.modelSummary.predictedCount, 10);
  assert.equal(predictedIdsSent.length, 10);
  assert.deepEqual(predictedIdsSent, [15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
  assert.equal(bundle.fire_events.find((e) => e.fire.fire_final === 1).prediction, null);
  assert.ok(bundle.fire_events.find((e) => e.fire.fire_final === 1).hazard);
  assert.ok(bundle.fire_events.find((e) => e.fire.fire_final === 15).prediction);
});

test("spatial-hashed trackFires clusters 5,000 points rapidly", () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const pts = [];
  for (let i = 0; i < 5000; i++) {
    const cluster = i % 500;
    const lon = 68 + (cluster % 25) * 0.2 + (i % 3) * 0.001;
    const lat = 26 + Math.floor(cluster / 25) * 0.2 + (i % 2) * 0.001;
    pts.push([lon, lat, 12.0, 1, 1, now - (i % 6) * 3600000, null, 2, 2, "h", "N20", []]);
  }
  const t0 = performance.now();
  const { events } = trackFires(pts);
  const elapsed = performance.now() - t0;
  assert.equal(events.length, 500);
  assert.ok(elapsed < 500, `Expected < 500ms, got ${elapsed.toFixed(1)}ms`);
});
