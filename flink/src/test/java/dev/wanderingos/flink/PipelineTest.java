package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.flink.runtime.testutils.MiniClusterResourceConfiguration;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.test.junit5.MiniClusterExtension;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

import static dev.wanderingos.flink.TestSupport.boundedEvents;
import static dev.wanderingos.flink.TestSupport.collect;
import static dev.wanderingos.flink.TestSupport.geo;
import static dev.wanderingos.flink.TestSupport.latPlusMeters;
import static dev.wanderingos.flink.TestSupport.lonPlusMeters;
import static dev.wanderingos.flink.TestSupport.note;
import static dev.wanderingos.flink.TestSupport.tripEnd;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The full composed pipeline ({@link StreamIntelligenceJob#buildPipeline}):
 * both operators, one output stream, discriminated exactly the way
 * wos.derived.v1 consumers do it — §3.2 envelopes with {@code type:"stay"} vs
 * records with {@code schema:"live_stats.v1"} (see flink/README.md contract).
 */
class PipelineTest {

    @RegisterExtension
    static final MiniClusterExtension MINI_CLUSTER = new MiniClusterExtension(
            new MiniClusterResourceConfiguration.Builder()
                    .setNumberTaskManagers(1)
                    .setNumberSlotsPerTaskManager(2)
                    .build());

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Test
    void oneStreamTwoRecordKindsKeyedByTrip() throws Exception {
        String tripId = "trip-mix";
        double lat = 37.78;
        double lon = -122.41;

        List<EventRecord> events = new ArrayList<>();
        // 12-min dwell with notes sprinkled in, then a walk-away.
        for (int i = 0; i <= 12; i++) {
            events.add(geo(tripId, i * 60_000L, latPlusMeters(lat, (i % 2 == 0) ? 15 : -15), lon));
        }
        // An untripped fix from the device mid-trip.
        events.add(geo(null, 30_000, 40.0, -100.0));
        events.add(note(tripId, 90_000));
        events.add(note(tripId, 200_000));
        events.add(geo(tripId, 780_000, lat, lonPlusMeters(lat, lon, 400)));
        events.add(geo(tripId, 840_000, lat, lonPlusMeters(lat, lon, 800)));
        events.add(tripEnd(tripId, 900_000));
        // Feed in event-time order — lateness handling has its own dedicated tests.
        events.sort(java.util.Comparator.comparingLong(e -> e.ts));

        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        List<DerivedRecord> out = collect(StreamIntelligenceJob.buildPipeline(boundedEvents(env, events)));

        List<JsonNode> stays = new ArrayList<>();
        List<JsonNode> stats = new ArrayList<>();
        Map<JsonNode, String> keys = out.stream().collect(Collectors.toMap(
                r -> {
                    try {
                        return MAPPER.readTree(r.json);
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                },
                r -> r.key));
        for (JsonNode n : keys.keySet()) {
            if (n.has("type") && "stay".equals(n.path("type").asText())) {
                stays.add(n);
            } else if ("live_stats.v1".equals(n.path("schema").asText())) {
                stats.add(n);
            } else {
                throw new AssertionError("unrecognized derived record: " + n);
            }
        }

        assertEquals(1, stays.size(), "the 12-min dwell yields one stay");
        JsonNode stay = stays.get(0);
        assertEquals(1, stay.get("schema").asInt(), "stays are canonical §3.2 envelopes");
        assertEquals(tripId, stay.get("tripId").asText());
        assertEquals(12, stay.get("meta").get("durationMin").asLong());
        assertEquals(tripId, keys.get(stay), "stay Kafka key = tripId (§5.3)");

        assertTrue(stats.size() >= 3, "several 60s windows of stats, got " + stats.size());
        Set<String> statKeys = stats.stream().map(keys::get).collect(Collectors.toSet());
        assertTrue(statKeys.contains(tripId));
        // Untripped windows are NOT publishable trips: the live-publisher
        // trusts live_stats.tripId, so the fallback key must never be emitted.
        assertTrue(!statKeys.contains("untripped"),
                "untripped fixes must not emit stats — the fallback key is not a tripId");
        stats.forEach(n -> assertEquals(tripId, n.get("tripId").asText(),
                "every emitted stats record names a real trip"));

        // Trip stats: km-so-far monotonic in windowEnd order.
        List<Double> tripKm = stats.stream()
                .filter(n -> tripId.equals(n.get("tripId").asText()))
                .sorted(java.util.Comparator.comparing(n -> n.get("windowEnd").asText()))
                .map(n -> n.get("kmSoFar").asDouble())
                .collect(Collectors.toList());
        for (int i = 1; i < tripKm.size(); i++) {
            assertTrue(tripKm.get(i) >= tripKm.get(i - 1), "kmSoFar monotonic");
        }
    }
}
