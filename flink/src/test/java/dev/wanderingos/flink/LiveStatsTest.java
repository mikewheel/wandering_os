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
import static dev.wanderingos.flink.TestSupport.lonPlusMeters;
import static dev.wanderingos.flink.TestSupport.note;
import static dev.wanderingos.flink.TestSupport.tripEnd;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Per-minute live stats, run in an embedded Flink cluster. */
class LiveStatsTest {

    @RegisterExtension
    static final MiniClusterExtension MINI_CLUSTER = new MiniClusterExtension(
            new MiniClusterResourceConfiguration.Builder()
                    .setNumberTaskManagers(1)
                    .setNumberSlotsPerTaskManager(2)
                    .build());

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final double LAT = 37.78;
    private static final double LON = -122.41;

    private static DataStream<DerivedRecord> liveStats(StreamExecutionEnvironment env, List<EventRecord> arrival) {
        return boundedEvents(env, arrival)
                .keyBy(e -> e.key)
                .process(new LiveStatsFunction());
    }

    private static List<JsonNode> statsSortedByWindow(List<DerivedRecord> records) {
        return records.stream()
                .map(r -> {
                    try {
                        return MAPPER.readTree(r.json);
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                })
                .sorted(Comparator.comparing(n -> n.get("windowEnd").asText()))
                .collect(Collectors.toList());
    }

    @Test
    void windowBoundariesCountsKmAndPace() throws Exception {
        String tripId = "trip-stats";
        // 100 m eastward hops. T0 is a whole minute, so windows are
        // [18:00:00,18:01:00), [18:01:00,18:02:00), [18:02:00,18:03:00).
        double lon1 = lonPlusMeters(LAT, LON, 100);
        double lon2 = lonPlusMeters(LAT, LON, 200);
        double lon3 = lonPlusMeters(LAT, LON, 300);

        List<EventRecord> events = new ArrayList<>();
        events.add(geo(tripId, 10_000, LAT, LON));
        events.add(geo(tripId, 50_000, LAT, lon1));
        events.add(note(tripId, 55_000));
        events.add(geo(tripId, 60_000, LAT, lon2));  // exactly on the boundary -> second window
        events.add(note(tripId, 70_000));
        events.add(geo(tripId, 110_000, LAT, lon3));
        events.add(note(tripId, 130_000));           // third window: no movement at all
        events.add(tripEnd(tripId, 150_000));

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stats = statsSortedByWindow(collect(liveStats(env, events)));

        assertEquals(3, stats.size());
        for (JsonNode s : stats) {
            assertEquals("live_stats.v1", s.get("schema").asText());
            assertEquals(tripId, s.get("tripId").asText());
        }

        JsonNode w1 = stats.get(0);
        assertEquals(Iso.formatMillis(T0 + 60_000), w1.get("windowEnd").asText());
        assertEquals(2, w1.get("counts").get("location").asLong(),
                "the fix exactly on the boundary belongs to the NEXT window");
        assertEquals(1, w1.get("counts").get("note").asLong());
        double km1 = Geo.haversineMeters(LAT, LON, LAT, lon1) / 1000.0;
        assertEquals(km1, w1.get("kmSoFar").asDouble(), 0.002);
        // 40 s to cover ~0.1 km -> ~6.67 min/km.
        assertEquals((40 / 60.0) / km1, w1.get("paceMinPerKm").asDouble(), 0.05);

        JsonNode w2 = stats.get(1);
        assertEquals(Iso.formatMillis(T0 + 120_000), w2.get("windowEnd").asText());
        assertEquals(2, w2.get("counts").get("location").asLong());
        assertEquals(1, w2.get("counts").get("note").asLong());
        double km2 = km1
                + Geo.haversineMeters(LAT, lon1, LAT, lon2) / 1000.0
                + Geo.haversineMeters(LAT, lon2, LAT, lon3) / 1000.0;
        assertEquals(km2, w2.get("kmSoFar").asDouble(), 0.002,
                "km bridges the last fix of the previous window");

        JsonNode w3 = stats.get(2);
        assertEquals(Iso.formatMillis(T0 + 180_000), w3.get("windowEnd").asText());
        assertEquals(1, w3.get("counts").get("note").asLong());
        assertNull(w3.get("counts").get("location"));
        assertEquals(w2.get("kmSoFar").asDouble(), w3.get("kmSoFar").asDouble(), 1e-9,
                "no movement -> km-so-far unchanged");
        assertTrue(w3.get("paceMinPerKm").isNull(), "no movement -> pace is null");

        // km-so-far is monotonically non-decreasing across windows.
        double previous = 0.0;
        for (JsonNode s : stats) {
            double km = s.get("kmSoFar").asDouble();
            assertTrue(km >= previous, "kmSoFar must be monotonic");
            previous = km;
        }
    }

    @Test
    void lateFixWithinTheBoundLandsInItsEventTimeWindow() throws Exception {
        String tripId = "trip-stats-late";
        double lon1 = lonPlusMeters(LAT, LON, 100);
        double lon2 = lonPlusMeters(LAT, LON, 200);

        // The 18:00:50 fix arrives after the 18:01:30 fix (40 s late, within
        // the 5-min bound), so it still lands in [18:00,18:01).
        List<EventRecord> events = new ArrayList<>();
        events.add(geo(tripId, 10_000, LAT, LON));
        events.add(geo(tripId, 90_000, LAT, lon2));
        events.add(geo(tripId, 50_000, LAT, lon1)); // late arrival
        events.add(tripEnd(tripId, 100_000));

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stats = statsSortedByWindow(collect(liveStats(env, events)));

        assertEquals(2, stats.size());
        assertEquals(2, stats.get(0).get("counts").get("location").asLong(),
                "the late fix must land in the first window");
        assertEquals(1, stats.get(1).get("counts").get("location").asLong());
        double km1 = Geo.haversineMeters(LAT, LON, LAT, lon1) / 1000.0;
        double kmTotal = km1 + Geo.haversineMeters(LAT, lon1, LAT, lon2) / 1000.0;
        assertEquals(km1, stats.get(0).get("kmSoFar").asDouble(), 0.002);
        assertEquals(kmTotal, stats.get(1).get("kmSoFar").asDouble(), 0.002,
                "distance is computed over event-time order, not arrival order");
    }

    @Test
    void aMinuteIsEmittedOnceFiveMinutesHavePassedOnTheTripsClock() throws Exception {
        String tripId = "trip-stats-open";
        List<EventRecord> events = new ArrayList<>();
        events.add(note(tripId, 10_000));
        events.add(note(tripId, 70_000));
        events.add(note(tripId, 6 * 60_000));        // 18:06 settles 18:00, and 18:01 is still open
        events.add(note("another-trip", 3_600_000)); // has no say in it

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stats = statsSortedByWindow(collect(liveStats(env, events)));

        assertEquals(1, stats.size());
        assertEquals(Iso.formatMillis(T0 + 60_000), stats.get(0).get("windowEnd").asText());
    }

    @Test
    void anEventForAMinuteAlreadyEmittedIsDropped() throws Exception {
        String tripId = "trip-stats-too-late";
        List<EventRecord> events = new ArrayList<>();
        events.add(note(tripId, 10_000));
        events.add(note(tripId, 7 * 60_000));
        events.add(note(tripId, 20_000));
        events.add(tripEnd(tripId, 8 * 60_000));

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<JsonNode> stats = statsSortedByWindow(collect(liveStats(env, events)));

        assertEquals(3, stats.size(), "one record per minute");
        assertEquals(1, stats.get(0).get("counts").get("note").asLong());
    }
}
