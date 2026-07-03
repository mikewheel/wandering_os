package dev.wanderingos.flink;

import org.apache.flink.api.common.state.ValueState;
import org.apache.flink.api.common.state.ValueStateDescriptor;
import org.apache.flink.api.common.typeinfo.Types;
import org.apache.flink.streaming.api.functions.windowing.ProcessWindowFunction;
import org.apache.flink.streaming.api.windowing.windows.TimeWindow;
import org.apache.flink.util.Collector;

import java.io.Serializable;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Live stats (PRD §11.1 #2): 60 s tumbling event-time windows per trip key.
 *
 * <p>Per window: event counts by type, km walked in the window (haversine over
 * consecutive :Geo deltas, sorted by event time, bridged from the last fix of
 * the previous window), and rolling pace (elapsed minutes across those same
 * deltas per km). {@code kmSoFar} is a running total kept in per-key
 * <em>global</em> state, so it is monotonically non-decreasing across windows
 * and survives window GC (and savepoints).
 */
public class LiveStatsFunction extends ProcessWindowFunction<EventRecord, DerivedRecord, String, TimeWindow> {

    private static final long serialVersionUID = 1L;

    public static final long WINDOW_SIZE_MS = 60_000L;

    /** Last :Geo fix carried across windows (Flink POJO state). */
    public static class GeoSample implements Serializable {
        private static final long serialVersionUID = 1L;

        public double lat;
        public double lon;
        public long ts;

        public GeoSample() {}

        public GeoSample(double lat, double lon, long ts) {
            this.lat = lat;
            this.lon = lon;
            this.ts = ts;
        }
    }

    private static final ValueStateDescriptor<Double> KM_SO_FAR =
            new ValueStateDescriptor<>("km-so-far", Types.DOUBLE);
    private static final ValueStateDescriptor<GeoSample> LAST_GEO =
            new ValueStateDescriptor<>("last-geo", Types.POJO(GeoSample.class));

    @Override
    public void process(String key, Context context, Iterable<EventRecord> elements, Collector<DerivedRecord> out)
            throws Exception {
        Map<String, Long> counts = new TreeMap<>();
        List<EventRecord> geo = new ArrayList<>();
        String tripId = null;
        for (EventRecord e : elements) {
            counts.merge(e.type != null ? e.type : "unknown", 1L, Long::sum);
            if (e.isGeo()) {
                geo.add(e);
            }
            if (tripId == null && e.tripId != null) {
                tripId = e.tripId;
            }
        }
        // Windows hand elements over in arrival order; distance needs event-time order.
        geo.sort(Comparator.comparingLong(e -> e.ts));

        ValueState<Double> kmState = context.globalState().getState(KM_SO_FAR);
        ValueState<GeoSample> lastState = context.globalState().getState(LAST_GEO);

        double kmSoFar = kmState.value() != null ? kmState.value() : 0.0;
        GeoSample prev = lastState.value();
        double windowKm = 0.0;
        long movingMs = 0L;
        for (EventRecord g : geo) {
            if (prev != null) {
                windowKm += Geo.haversineMeters(prev.lat, prev.lon, g.lat, g.lon) / 1000.0;
                movingMs += Math.max(0L, g.ts - prev.ts);
            }
            prev = new GeoSample(g.lat, g.lon, g.ts);
        }
        kmSoFar += windowKm;
        if (!geo.isEmpty()) {
            kmState.update(kmSoFar);
            lastState.update(prev);
        }

        // Untripped windows (key = device-id fallback) are not publishable
        // trips — emitting them would hand the live-publisher a garbage
        // tripId. State still advanced above, so a later trip_start on this
        // key continues the km tally correctly.
        if (tripId == null) {
            return;
        }
        Double paceMinPerKm = (windowKm > 1e-6 && movingMs > 0) ? (movingMs / 60_000.0) / windowKm : null;
        String json = Envelopes.buildLiveStatsJson(
                tripId, context.window().getEnd(), kmSoFar, paceMinPerKm, counts);
        out.collect(new DerivedRecord(key, json));
    }
}
