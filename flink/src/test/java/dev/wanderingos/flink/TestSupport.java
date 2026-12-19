package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.flink.api.common.eventtime.SerializableTimestampAssigner;
import org.apache.flink.api.common.eventtime.Watermark;
import org.apache.flink.api.common.eventtime.WatermarkGenerator;
import org.apache.flink.api.common.eventtime.WatermarkOutput;
import org.apache.flink.api.common.eventtime.WatermarkStrategy;
import org.apache.flink.api.common.typeinfo.TypeInformation;
import org.apache.flink.streaming.api.datastream.DataStream;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.util.CloseableIterator;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;
import java.util.stream.Collectors;

/** Shared helpers for the MiniCluster harness tests. */
final class TestSupport {

    /** A whole minute, so offsets line up with the minutes of live stats. */
    static final long T0 = Iso.parseMillis("2026-06-03T18:00:00.000Z");

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private TestSupport() {}

    static EventRecord geo(String tripId, long offsetMs, double lat, double lon) {
        String key = tripId != null ? tripId : "untripped";
        return new EventRecord(key, UUID.randomUUID().toString(), "location", tripId, T0 + offsetMs, lat, lon);
    }

    static EventRecord note(String tripId, long offsetMs) {
        String key = tripId != null ? tripId : "untripped";
        return new EventRecord(key, UUID.randomUUID().toString(), "note", tripId, T0 + offsetMs, null, null);
    }

    static EventRecord tripEnd(String tripId, long offsetMs) {
        return new EventRecord(tripId, UUID.randomUUID().toString(), "trip_end", tripId, T0 + offsetMs, null, null);
    }

    /** ~N metres north of {@code lat}. */
    static double latPlusMeters(double lat, double meters) {
        return lat + meters / 111_320.0;
    }

    /** ~N metres east of {@code lon} at latitude {@code lat}. */
    static double lonPlusMeters(double lat, double lon, double meters) {
        return lon + meters / (111_320.0 * Math.cos(Math.toRadians(lat)));
    }

    /**
     * A watermark after every event, trailing the newest by five minutes. The operators ignore
     * watermarks, and running the same events under different ones shows it.
     */
    static WatermarkStrategy<EventRecord> watermarkPerEvent() {
        return WatermarkStrategy
                .<EventRecord>forGenerator(ctx -> new WatermarkGenerator<EventRecord>() {
                    private long maxTs = Long.MIN_VALUE;

                    @Override
                    public void onEvent(EventRecord event, long eventTimestamp, WatermarkOutput output) {
                        maxTs = Math.max(maxTs, eventTimestamp);
                        output.emitWatermark(new Watermark(maxTs - TripTimeline.ALLOWANCE_MS - 1));
                    }

                    @Override
                    public void onPeriodicEmit(WatermarkOutput output) {
                        // punctuated only
                    }
                })
                .withTimestampAssigner((SerializableTimestampAssigner<EventRecord>) (event, ts) -> event.ts);
    }

    /** Bounded source with a watermark after every event. */
    static DataStream<EventRecord> boundedEvents(StreamExecutionEnvironment env, List<EventRecord> arrivalOrder) {
        return env.fromData(arrivalOrder, TypeInformation.of(EventRecord.class))
                .assignTimestampsAndWatermarks(watermarkPerEvent())
                .setParallelism(1); // keeps the arrival order
    }

    /** Bounded source whose only watermark comes after the last event. */
    static DataStream<EventRecord> eventsAtOnce(StreamExecutionEnvironment env, List<EventRecord> arrivalOrder) {
        return env.fromData(arrivalOrder, TypeInformation.of(EventRecord.class))
                .assignTimestampsAndWatermarks(WatermarkStrategy.<EventRecord>noWatermarks()
                        .withTimestampAssigner((SerializableTimestampAssigner<EventRecord>) (event, ts) -> event.ts))
                .setParallelism(1);
    }

    /** The stays among the records, by start time. */
    static List<JsonNode> stays(List<DerivedRecord> records) {
        return records.stream()
                .map(TestSupport::json)
                .filter(n -> "stay".equals(n.path("type").asText()))
                .sorted(Comparator.comparing(n -> n.get("meta").get("start").asText()))
                .collect(Collectors.toList());
    }

    static List<DerivedRecord> ofTrip(String tripId, List<DerivedRecord> records) {
        return records.stream().filter(r -> tripId.equals(r.key)).collect(Collectors.toList());
    }

    /** Payloads in a fixed order, for comparing two runs. */
    static List<String> sortedJson(List<DerivedRecord> records) {
        return records.stream().map(r -> r.json).sorted().collect(Collectors.toList());
    }

    static JsonNode json(DerivedRecord record) {
        try {
            return MAPPER.readTree(record.json);
        } catch (Exception e) {
            throw new IllegalStateException("not JSON: " + record.json, e);
        }
    }

    static List<DerivedRecord> collect(DataStream<DerivedRecord> stream) throws Exception {
        List<DerivedRecord> result = new ArrayList<>();
        try (CloseableIterator<DerivedRecord> it = stream.executeAndCollect()) {
            it.forEachRemaining(result::add);
        }
        return result;
    }
}
