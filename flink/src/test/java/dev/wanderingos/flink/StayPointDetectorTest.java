package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.flink.runtime.testutils.MiniClusterResourceConfiguration;
import org.apache.flink.streaming.api.datastream.DataStream;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.test.junit5.MiniClusterExtension;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.stream.Collectors;

import static dev.wanderingos.flink.TestSupport.T0;
import static dev.wanderingos.flink.TestSupport.boundedEvents;
import static dev.wanderingos.flink.TestSupport.collect;
import static dev.wanderingos.flink.TestSupport.geo;
import static dev.wanderingos.flink.TestSupport.latPlusMeters;
import static dev.wanderingos.flink.TestSupport.lonPlusMeters;
import static dev.wanderingos.flink.TestSupport.tripEnd;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * MiniCluster harness tests for the stay-point detector (PRD §11.3 / §15).
 * Headless — bounded sources, no Kafka, no Docker.
 */
class StayPointDetectorTest {

    @RegisterExtension
    static final MiniClusterExtension MINI_CLUSTER = new MiniClusterExtension(
            new MiniClusterResourceConfiguration.Builder()
                    .setNumberTaskManagers(1)
                    .setNumberSlotsPerTaskManager(2)
                    .build());

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final double DWELL_LAT = 37.78;
    private static final double DWELL_LON = -122.41;

    private static DataStream<DerivedRecord> detector(StreamExecutionEnvironment env, List<EventRecord> arrival) {
        return boundedEvents(env, arrival)
                .keyBy(e -> e.key)
                .process(new StayPointDetector());
    }

    private static List<JsonNode> stays(List<DerivedRecord> records) {
        return records.stream()
                .map(r -> {
                    try {
                        return MAPPER.readTree(r.json);
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                })
                .sorted(Comparator.comparing(n -> n.get("meta").get("start").asText()))
                .collect(Collectors.toList());
    }

    /** Approach walk → 15-min dwell → walk away, all one trip, one point per minute. */
    private static List<EventRecord> singleDwellTrip(String tripId) {
        List<EventRecord> events = new ArrayList<>();
        events.add(geo(tripId, 0, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, -900)));
        events.add(geo(tripId, 60_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, -600)));
        events.add(geo(tripId, 120_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, -300)));
        // Dwell 18:03:00–18:18:00 — 16 fixes jittering ±20 m around the spot.
        for (int i = 0; i <= 15; i++) {
            events.add(geo(tripId, 180_000 + i * 60_000L,
                    latPlusMeters(DWELL_LAT, (i % 2 == 0) ? 20 : -20), DWELL_LON));
        }
        events.add(geo(tripId, 1_140_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 300)));
        events.add(geo(tripId, 1_200_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 600)));
        events.add(geo(tripId, 1_260_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 900)));
        events.add(tripEnd(tripId, 1_320_000));
        return events;
    }

    @Test
    void deliberatelyLateBatchNeitherSplitsNorDuplicatesTheStay() throws Exception {
        List<EventRecord> inOrder = singleDwellTrip("trip-late");

        // The upload batch covering 18:15–18:18 arrives AFTER the first
        // walk-away fix (18:19) — out of order, but within the 5-min bound.
        // Processed in arrival order this would truncate the stay at 18:14 and
        // strand the tail; the detector must put it back in order first.
        List<EventRecord> arrival = new ArrayList<>();
        List<EventRecord> lateBatch = new ArrayList<>();
        for (EventRecord e : inOrder) {
            long off = e.ts - T0;
            if (off >= 900_000 && off <= 1_080_000) {
                lateBatch.add(e);
            }
        }
        for (EventRecord e : inOrder) {
            long off = e.ts - T0;
            if (off >= 900_000 && off <= 1_080_000) {
                continue;
            }
            arrival.add(e);
            if (off == 1_140_000) {
                arrival.addAll(lateBatch);
            }
        }

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stays = stays(collect(detector(env, arrival)));

        assertEquals(1, stays.size(), "one dwell -> exactly one stay, not duplicated, not split");
        JsonNode stay = stays.get(0);
        assertEquals("stay", stay.get("type").asText());
        assertEquals("trip-late", stay.get("tripId").asText());
        assertEquals(Iso.formatMillis(T0 + 180_000), stay.get("meta").get("start").asText());
        assertEquals(Iso.formatMillis(T0 + 1_080_000), stay.get("meta").get("end").asText(),
                "the late batch must extend the stay to its true end");
        assertEquals(15, stay.get("meta").get("durationMin").asLong());
        double centroidError = Geo.haversineMeters(
                stay.get("meta").get("lat").asDouble(), stay.get("meta").get("lon").asDouble(),
                DWELL_LAT, DWELL_LON);
        assertTrue(centroidError < 10, "centroid within 10 m of the dwell spot, was " + centroidError);
        assertEquals('8', stay.get("eventId").asText().charAt(14), "deterministic id, version nibble 8");
    }

    @Test
    void inOrderAndLateArrivalProduceTheSameStay() throws Exception {
        StreamExecutionEnvironment env1 = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> inOrderStays = stays(collect(detector(env1, singleDwellTrip("trip-late"))));

        assertEquals(1, inOrderStays.size());
        assertEquals(Iso.formatMillis(T0 + 1_080_000), inOrderStays.get(0).get("meta").get("end").asText());
        // Same trip content -> same deterministic eventId as the late-arrival variant.
        assertEquals(
                DeterministicIds.stayEventId("trip-late",
                        Iso.formatMillis(T0 + 180_000), Iso.formatMillis(T0 + 1_080_000)),
                inOrderStays.get(0).get("eventId").asText());
    }

    @Test
    void shortPauseBelowTenMinutesEmitsNothing() throws Exception {
        String tripId = "trip-pause";
        List<EventRecord> events = new ArrayList<>();
        events.add(geo(tripId, 0, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, -600)));
        events.add(geo(tripId, 60_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, -300)));
        // 8-min pause (18:02–18:10) — under the 10-min threshold.
        for (int i = 0; i <= 8; i++) {
            events.add(geo(tripId, 120_000 + i * 60_000L,
                    latPlusMeters(DWELL_LAT, (i % 2 == 0) ? 15 : -15), DWELL_LON));
        }
        events.add(geo(tripId, 660_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 300)));
        events.add(geo(tripId, 720_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 600)));
        events.add(tripEnd(tripId, 780_000));

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<DerivedRecord> out = collect(detector(env, events));
        assertTrue(out.isEmpty(), "a movement gap under 10 min is not a stay, got " + out);
    }

    private static List<EventRecord> twoDwellTrip(String tripId) {
        double latB = DWELL_LAT;
        double lonB = lonPlusMeters(DWELL_LAT, DWELL_LON, 1_500);
        List<EventRecord> events = new ArrayList<>();
        // Dwell 1: 18:00–18:12 (12 min, 13 fixes).
        for (int i = 0; i <= 12; i++) {
            events.add(geo(tripId, i * 60_000L,
                    latPlusMeters(DWELL_LAT, (i % 2 == 0) ? 20 : -20), DWELL_LON));
        }
        // Two walking fixes towards B.
        events.add(geo(tripId, 780_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 400)));
        events.add(geo(tripId, 840_000, DWELL_LAT, lonPlusMeters(DWELL_LAT, DWELL_LON, 800)));
        // Dwell 2: 18:15–18:35 (20 min, 21 fixes), 1.5 km east. The trip ends there.
        for (int i = 0; i <= 20; i++) {
            events.add(geo(tripId, 900_000 + i * 60_000L,
                    latPlusMeters(latB, (i % 2 == 0) ? 20 : -20), lonB));
        }
        events.add(tripEnd(tripId, 2_160_000));
        return events;
    }

    @Test
    void twoDistinctDwellsEmitTwoStaysWithCorrectCentroidsAndDurations() throws Exception {
        String tripId = "trip-two";
        double latB = DWELL_LAT;
        double lonB = lonPlusMeters(DWELL_LAT, DWELL_LON, 1_500);

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stays = stays(collect(detector(env, twoDwellTrip(tripId))));

        assertEquals(2, stays.size(), "two dwells -> two stays");

        JsonNode first = stays.get(0);
        assertEquals(Iso.formatMillis(T0), first.get("meta").get("start").asText());
        assertEquals(Iso.formatMillis(T0 + 720_000), first.get("meta").get("end").asText());
        assertEquals(12, first.get("meta").get("durationMin").asLong());
        double errA = Geo.haversineMeters(
                first.get("meta").get("lat").asDouble(), first.get("meta").get("lon").asDouble(),
                DWELL_LAT, DWELL_LON);
        assertTrue(errA < 10, "dwell-1 centroid within 10 m, was " + errA);

        JsonNode second = stays.get(1);
        assertEquals(Iso.formatMillis(T0 + 900_000), second.get("meta").get("start").asText());
        assertEquals(Iso.formatMillis(T0 + 2_100_000), second.get("meta").get("end").asText(),
                "the end of the trip closes the second stay");
        assertEquals(20, second.get("meta").get("durationMin").asLong());
        double errB = Geo.haversineMeters(
                second.get("meta").get("lat").asDouble(), second.get("meta").get("lon").asDouble(),
                latB, lonB);
        assertTrue(errB < 10, "dwell-2 centroid within 10 m, was " + errB);

        assertNotEquals(first.get("eventId").asText(), second.get("eventId").asText());
        // Sanity: the two dwells really are two distinct places, far beyond the radius.
        assertTrue(Geo.haversineMeters(DWELL_LAT, DWELL_LON, latB, lonB) > 4 * StayCluster.RADIUS_M);
    }

    @Test
    void replayingTheTripRegeneratesIdenticalStayIds() throws Exception {
        StreamExecutionEnvironment env1 = StreamExecutionEnvironment.getExecutionEnvironment();
        List<String> firstRun = stays(collect(detector(env1, twoDwellTrip("trip-replay")))).stream()
                .map(n -> n.get("eventId").asText()).collect(Collectors.toList());

        StreamExecutionEnvironment env2 = StreamExecutionEnvironment.getExecutionEnvironment();
        List<String> secondRun = stays(collect(detector(env2, twoDwellTrip("trip-replay")))).stream()
                .map(n -> n.get("eventId").asText()).collect(Collectors.toList());

        assertEquals(2, firstRun.size());
        assertEquals(firstRun, secondRun, "replays must regenerate byte-identical stay ids");
    }
}
