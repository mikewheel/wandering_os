package dev.wanderingos.flink;

import org.apache.flink.api.common.functions.OpenContext;
import org.apache.flink.api.common.state.ValueState;
import org.apache.flink.api.common.state.ValueStateDescriptor;
import org.apache.flink.api.common.typeinfo.Types;
import org.apache.flink.streaming.api.functions.KeyedProcessFunction;
import org.apache.flink.util.Collector;

import java.util.List;

/**
 * Finds stays: at least 10 minutes within 150 m. Emits each one as a {@code stay} envelope when
 * something in the trip closes it:
 *
 * <ul>
 *   <li>a fix outside the radius
 *   <li>{@code trip_pause} or {@code trip_end}
 *   <li>a gap during which the phone was not recording, see {@link StayCluster#isRecordingBreak}
 * </ul>
 *
 * <p>Time alone closes nothing, because silence can mean that the traveler is still there. The
 * operator has no timers, so the stays depend only on the trip's events and their order.
 * {@link TripTimeline} supplies that order.
 */
public class StayPointDetector extends KeyedProcessFunction<String, EventRecord, DerivedRecord> {

    private static final long serialVersionUID = 1L;

    private transient TripTimeline timeline;
    private transient ValueState<StayCluster> openCluster;

    @Override
    public void open(OpenContext openContext) {
        timeline = new TripTimeline(getRuntimeContext());
        openCluster = getRuntimeContext().getState(new ValueStateDescriptor<>(
                "open-cluster", Types.POJO(StayCluster.class)));
    }

    @Override
    public void processElement(EventRecord event, Context ctx, Collector<DerivedRecord> out) throws Exception {
        if (!event.isActivity()) {
            return;
        }
        if (timeline.isNewReplay(event)) {
            timeline.clear();
            openCluster.clear();
        }
        timeline.tick(event);
        if (event.isGeo() || event.closesStay()) {
            timeline.hold(event);
        }
        // Nothing follows trip_end to move the clocks, so it releases everything before it.
        List<EventRecord> ready = event.isTripEnd() ? timeline.releaseThrough(event.ts) : timeline.release();
        if (ready.isEmpty()) {
            return;
        }
        StayCluster cluster = openCluster.value();
        for (EventRecord next : ready) {
            if (next.isGeo()) {
                cluster = follow(cluster, next, out);
            }
            if (next.closesStay()) {
                close(cluster, next, out);
                cluster = null;
            }
        }
        openCluster.update(cluster);
    }

    /** Extends the cluster with a fix, or closes it and starts another there. */
    private static StayCluster follow(StayCluster cluster, EventRecord fix, Collector<DerivedRecord> out) {
        if (cluster == null) {
            return StayCluster.startingAt(fix, fix.streamSessionId);
        }
        if (!cluster.isRecordingBreak(fix)) {
            cluster.restUntilDepartureFor(fix);
            if (cluster.contains(fix)) {
                cluster.add(fix);
                return cluster;
            }
        }
        close(cluster, fix, out);
        return StayCluster.startingAt(fix, cluster.streamSessionId);
    }

    private static void close(StayCluster cluster, EventRecord closedBy, Collector<DerivedRecord> out) {
        if (cluster == null || !cluster.isStay()) {
            return;
        }
        out.collect(new DerivedRecord(closedBy.key, Envelopes.buildStayJson(
                closedBy.tripId, closedBy.key,
                cluster.centroidLat(), cluster.centroidLon(), cluster.startTs, cluster.endTs)));
    }
}
