package dev.wanderingos.flink;

import org.apache.flink.api.common.functions.OpenContext;
import org.apache.flink.api.common.state.MapState;
import org.apache.flink.api.common.state.MapStateDescriptor;
import org.apache.flink.api.common.state.ValueState;
import org.apache.flink.api.common.state.ValueStateDescriptor;
import org.apache.flink.api.common.typeinfo.Types;
import org.apache.flink.streaming.api.functions.KeyedProcessFunction;
import org.apache.flink.util.Collector;

import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Live stats: one {@code live_stats.v1} record for each minute of a trip that has events.
 *
 * <p>A record holds the minute's event counts by type, its pace, and the distance covered since the
 * trip began. Distance is summed over consecutive fixes in capture order, across minute boundaries.
 * {@link TripTimeline} supplies the order. A minute is emitted once the trip's clock is far enough
 * past it, or at {@code trip_end}.
 */
public class LiveStatsFunction extends KeyedProcessFunction<String, EventRecord, DerivedRecord> {

    private static final long serialVersionUID = 1L;

    public static final long MINUTE_MS = 60_000L;

    /** Running totals of a trip and of its current minute (Flink POJO state). */
    public static class Totals {
        public double kmSoFar;
        /** The last fix. Null before the first. */
        public Double lastLat;
        public Double lastLon;
        public long lastFixTs;

        /** Null when no minute is open. */
        public Long minuteStart;
        public double minuteKm;
        public long minuteMovingMs;
    }

    private transient TripTimeline timeline;
    private transient ValueState<Totals> totalsState;
    private transient MapState<String, Long> minuteCounts;

    @Override
    public void open(OpenContext openContext) {
        timeline = new TripTimeline(getRuntimeContext());
        totalsState = getRuntimeContext().getState(new ValueStateDescriptor<>(
                "trip-totals", Types.POJO(Totals.class)));
        minuteCounts = getRuntimeContext().getMapState(new MapStateDescriptor<>(
                "minute-counts", Types.STRING, Types.LONG));
    }

    @Override
    public void processElement(EventRecord event, Context ctx, Collector<DerivedRecord> out) throws Exception {
        if (!event.isActivity() || event.tripId == null) {
            return; // stats belong to a trip's page
        }
        if (timeline.isNewReplay(event)) {
            timeline.clear();
            totalsState.clear();
            minuteCounts.clear();
        }
        timeline.tick(event);
        timeline.hold(event);

        Totals totals = totalsState.value() != null ? totalsState.value() : new Totals();
        // Nothing follows trip_end to move the clocks, so it releases its whole minute.
        List<EventRecord> ready = event.isTripEnd()
                ? timeline.releaseThrough(minuteOf(event.ts) + MINUTE_MS - 1)
                : timeline.release();
        for (EventRecord next : ready) {
            long minute = minuteOf(next.ts);
            if (totals.minuteStart != null && totals.minuteStart != minute) {
                emitMinute(totals, event, out);
            }
            totals.minuteStart = minute;
            count(next, totals);
        }
        if (totals.minuteStart != null && timeline.settleBefore(totals.minuteStart + MINUTE_MS)) {
            emitMinute(totals, event, out);
        }
        totalsState.update(totals);
    }

    private void count(EventRecord event, Totals totals) throws Exception {
        String type = event.type != null ? event.type : "unknown";
        Long soFar = minuteCounts.get(type);
        minuteCounts.put(type, soFar == null ? 1L : soFar + 1);
        if (!event.isGeo()) {
            return;
        }
        if (totals.lastLat != null) {
            double km = Geo.haversineMeters(totals.lastLat, totals.lastLon, event.lat, event.lon) / 1000.0;
            totals.kmSoFar += km;
            totals.minuteKm += km;
            totals.minuteMovingMs += event.ts - totals.lastFixTs;
        }
        totals.lastLat = event.lat;
        totals.lastLon = event.lon;
        totals.lastFixTs = event.ts;
    }

    private void emitMinute(Totals totals, EventRecord trigger, Collector<DerivedRecord> out) throws Exception {
        Map<String, Long> counts = new TreeMap<>();
        for (Map.Entry<String, Long> entry : minuteCounts.entries()) {
            counts.put(entry.getKey(), entry.getValue());
        }
        Double paceMinPerKm = totals.minuteKm > 1e-6 && totals.minuteMovingMs > 0
                ? (totals.minuteMovingMs / 60_000.0) / totals.minuteKm
                : null;
        out.collect(new DerivedRecord(trigger.key, Envelopes.buildLiveStatsJson(
                trigger.tripId, totals.minuteStart + MINUTE_MS, totals.kmSoFar, paceMinPerKm, counts)));
        minuteCounts.clear();
        totals.minuteStart = null;
        totals.minuteKm = 0;
        totals.minuteMovingMs = 0;
    }

    private static long minuteOf(long ts) {
        return Math.floorDiv(ts, MINUTE_MS) * MINUTE_MS;
    }
}
