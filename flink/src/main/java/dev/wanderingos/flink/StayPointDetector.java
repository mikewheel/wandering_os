package dev.wanderingos.flink;

import org.apache.flink.api.common.state.MapState;
import org.apache.flink.api.common.state.MapStateDescriptor;
import org.apache.flink.api.common.state.ValueState;
import org.apache.flink.api.common.state.ValueStateDescriptor;
import org.apache.flink.api.common.typeinfo.Types;
import org.apache.flink.configuration.Configuration;
import org.apache.flink.streaming.api.functions.KeyedProcessFunction;
import org.apache.flink.util.Collector;

import java.io.Serializable;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Stay-point detector (PRD §11.1 #1).
 *
 * <p>Clusters consecutive :Geo events within {@value #RADIUS_M} m of the
 * running centroid; when a cluster spanning &ge; {@value #MIN_DURATION_MIN}
 * min breaks (a point lands outside the radius) — or the watermark passes the
 * cluster end by {@value #GAP_MIN} min with nothing extending it — it emits a
 * canonical §3.2 {@code stay} envelope with a deterministic eventId.
 *
 * <p><b>Why a KeyedProcessFunction and not session windows:</b> a stay
 * boundary is a <em>spatial</em> predicate (150 m from the centroid), not a
 * temporal gap — session windows can only sessionize on time between events,
 * so a slow continuous walk would merge into one giant "session" and a
 * GPS-dense dwell would never split from the walk that follows it. The
 * cluster state (centroid sums, span) and the emit-on-break/emit-on-gap rules
 * map directly onto keyed state + event-time timers.
 *
 * <p><b>Late data (teaching note #4):</b> the app uploads in batches, so
 * out-of-order arrival is a daily reality, not a corner case. Points are
 * buffered in {@link MapState} keyed by timestamp and only folded into the
 * cluster once the watermark passes them, in event-time order. Anything that
 * arrives later than the watermark bound (5 min) is dropped here — the graph
 * replay path will still see it, but a live stay must not flap. Within the
 * bound, lateness therefore cannot split or duplicate a stay.
 */
public class StayPointDetector extends KeyedProcessFunction<String, EventRecord, DerivedRecord> {

    private static final long serialVersionUID = 1L;

    public static final double RADIUS_M = 150.0;
    public static final int MIN_DURATION_MIN = 10;
    public static final long MIN_DURATION_MS = MIN_DURATION_MIN * 60_000L;
    /** Event-time silence after which a qualifying cluster is closed and emitted. */
    public static final int GAP_MIN = 10;
    public static final long GAP_MS = GAP_MIN * 60_000L;

    /** Cluster accumulator (Flink POJO state). */
    public static class Cluster implements Serializable {
        private static final long serialVersionUID = 1L;

        public double sumLat;
        public double sumLon;
        public int n;
        public long startTs;
        public long endTs;
        public String tripId; // nullable — from the first clustered event

        public Cluster() {}

        public double centroidLat() {
            return sumLat / n;
        }

        public double centroidLon() {
            return sumLon / n;
        }

        public long spanMs() {
            return endTs - startTs;
        }
    }

    private transient MapState<Long, List<EventRecord>> buffer;
    private transient ValueState<Cluster> cluster;

    @Override
    public void open(Configuration parameters) {
        buffer = getRuntimeContext().getMapState(new MapStateDescriptor<>(
                "stay-buffer", Types.LONG, Types.LIST(Types.POJO(EventRecord.class))));
        cluster = getRuntimeContext().getState(new ValueStateDescriptor<>(
                "stay-cluster", Types.POJO(Cluster.class)));
    }

    @Override
    public void processElement(EventRecord event, Context ctx, Collector<DerivedRecord> out) throws Exception {
        if (!event.isGeo()) {
            return; // non-geo events still advance the watermark; nothing to cluster
        }
        long watermark = ctx.timerService().currentWatermark();
        if (event.ts <= watermark) {
            return; // beyond the 5-min out-of-orderness bound — dropped, see class doc
        }
        List<EventRecord> atTs = buffer.get(event.ts);
        if (atTs == null) {
            atTs = new ArrayList<>();
        }
        atTs.add(event);
        buffer.put(event.ts, atTs);
        // Fires once the watermark passes this point; the point is then safe to order.
        ctx.timerService().registerEventTimeTimer(event.ts);
    }

    @Override
    public void onTimer(long timestamp, OnTimerContext ctx, Collector<DerivedRecord> out) throws Exception {
        long watermark = ctx.timerService().currentWatermark();
        String key = ctx.getCurrentKey();

        // 1. Fold every buffered point the watermark has passed, in event-time order.
        List<Long> ready = new ArrayList<>();
        for (Long ts : buffer.keys()) {
            if (ts <= watermark) {
                ready.add(ts);
            }
        }
        Collections.sort(ready);
        Cluster current = cluster.value();
        for (Long ts : ready) {
            for (EventRecord event : buffer.get(ts)) {
                current = ingest(current, event, key, ctx, out);
            }
            buffer.remove(ts);
        }

        // 2. Gap closure: the watermark moved past the cluster with nothing extending
        //    or breaking it (trip ended, phone went quiet). Emit if it qualifies.
        if (current != null && watermark >= safeAdd(current.endTs, GAP_MS)) {
            if (current.spanMs() >= MIN_DURATION_MS) {
                emit(current, key, out);
            }
            current = null;
        }
        cluster.update(current);
    }

    private Cluster ingest(Cluster current, EventRecord event, String key, OnTimerContext ctx,
                           Collector<DerivedRecord> out) {
        if (current != null
                && Geo.haversineMeters(current.centroidLat(), current.centroidLon(), event.lat, event.lon) <= RADIUS_M) {
            current.sumLat += event.lat;
            current.sumLon += event.lon;
            current.n += 1;
            current.endTs = Math.max(current.endTs, event.ts);
            if (current.tripId == null) {
                current.tripId = event.tripId;
            }
            ctx.timerService().registerEventTimeTimer(safeAdd(current.endTs, GAP_MS));
            return current;
        }
        if (current != null && current.spanMs() >= MIN_DURATION_MS) {
            emit(current, key, out); // the cluster broke after a qualifying dwell
        }
        Cluster fresh = new Cluster();
        fresh.sumLat = event.lat;
        fresh.sumLon = event.lon;
        fresh.n = 1;
        fresh.startTs = event.ts;
        fresh.endTs = event.ts;
        fresh.tripId = event.tripId;
        ctx.timerService().registerEventTimeTimer(safeAdd(fresh.endTs, GAP_MS));
        return fresh;
    }

    private void emit(Cluster c, String key, Collector<DerivedRecord> out) {
        String json = Envelopes.buildStayJson(c.tripId, key, c.centroidLat(), c.centroidLon(), c.startTs, c.endTs);
        out.collect(new DerivedRecord(key, json));
    }

    private static long safeAdd(long a, long b) {
        long r = a + b;
        return r < a ? Long.MAX_VALUE : r; // final watermark is Long.MAX_VALUE
    }
}
