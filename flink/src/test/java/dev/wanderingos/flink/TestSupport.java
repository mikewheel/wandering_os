package dev.wanderingos.flink;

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
import java.util.List;
import java.util.UUID;

/** Shared helpers for the MiniCluster harness tests. */
final class TestSupport {

    /** Whole-minute UTC instant → aligned with 60 s tumbling window boundaries. */
    static final long T0 = Iso.parseMillis("2026-06-03T18:00:00.000Z");

    /** Mirrors {@code StreamIntelligenceJob.OUT_OF_ORDERNESS} (5 min, PRD §11.1). */
    static final long OUT_OF_ORDERNESS_MS = 5 * 60_000L;

    private TestSupport() {}

    static EventRecord geo(String tripId, long offsetMs, double lat, double lon) {
        String key = tripId != null ? tripId : "untripped";
        return new EventRecord(key, UUID.randomUUID().toString(), "location", tripId, T0 + offsetMs, lat, lon);
    }

    static EventRecord note(String tripId, long offsetMs) {
        String key = tripId != null ? tripId : "untripped";
        return new EventRecord(key, UUID.randomUUID().toString(), "note", tripId, T0 + offsetMs, null, null);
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
     * Production semantics (bounded out-of-orderness = 5 min) but emitted on
     * <em>every</em> event, so the watermark genuinely advances mid-stream and
     * the late-batch scenarios exercise buffering/ordering instead of hiding
     * behind the final Long.MAX_VALUE watermark of a bounded source.
     */
    static WatermarkStrategy<EventRecord> perEventBoundedOutOfOrderness() {
        return WatermarkStrategy
                .<EventRecord>forGenerator(ctx -> new WatermarkGenerator<EventRecord>() {
                    private long maxTs = Long.MIN_VALUE;

                    @Override
                    public void onEvent(EventRecord event, long eventTimestamp, WatermarkOutput output) {
                        maxTs = Math.max(maxTs, eventTimestamp);
                        output.emitWatermark(new Watermark(maxTs - OUT_OF_ORDERNESS_MS - 1));
                    }

                    @Override
                    public void onPeriodicEmit(WatermarkOutput output) {
                        // punctuated only
                    }
                })
                .withTimestampAssigner((SerializableTimestampAssigner<EventRecord>) (event, ts) -> event.ts);
    }

    /** Bounded source with production-shaped (but per-event) watermarks. */
    static DataStream<EventRecord> boundedEvents(StreamExecutionEnvironment env, List<EventRecord> arrivalOrder) {
        return env.fromData(arrivalOrder, TypeInformation.of(EventRecord.class))
                .assignTimestampsAndWatermarks(perEventBoundedOutOfOrderness());
    }

    static List<DerivedRecord> collect(DataStream<DerivedRecord> stream) throws Exception {
        List<DerivedRecord> result = new ArrayList<>();
        try (CloseableIterator<DerivedRecord> it = stream.executeAndCollect()) {
            it.forEachRemaining(result::add);
        }
        return result;
    }
}
