package dev.wanderingos.flink;

import org.apache.flink.api.common.functions.RuntimeContext;
import org.apache.flink.api.common.state.MapState;
import org.apache.flink.api.common.state.MapStateDescriptor;
import org.apache.flink.api.common.state.ValueState;
import org.apache.flink.api.common.state.ValueStateDescriptor;
import org.apache.flink.api.common.typeinfo.Types;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * Keyed state that puts one trip's events into capture order.
 *
 * <p>Events arrive out of order: fixes are uploaded in batches, and a phone that was offline sends
 * hours of events at once. Each event therefore waits until newer events of the same trip show that
 * {@link #ALLOWANCE_MS} has passed since it arrived, on two clocks:
 *
 * <ul>
 *   <li>capture time, from the phone's {@code createdAt}
 *   <li>receipt time, from the server's {@code receivedAt}, which keeps a bulk upload together even
 *       though it spans hours of capture time
 * </ul>
 *
 * <p>Both clocks come from the trip's own events, so other trips, replay speed and Flink watermarks
 * have no effect on the order. An event that arrives after its place in the order has been passed is
 * dropped, and so is a repeat of an event that is still waiting.
 */
public final class TripTimeline {

    public static final long ALLOWANCE_MS = 5 * 60_000L;

    private static final long NONE = Long.MIN_VALUE;

    /** A trip's clocks and its position in the order (Flink POJO state). */
    public static class Clock {
        public long captured = NONE;
        public long received = NONE;
        /** Events captured up to here have been released. */
        public long releasedThrough = NONE;
        /** Capture time of the first waiting event, or NONE. */
        public long firstWaiting = NONE;
    }

    /** An event and the clock readings that must be passed before its release (Flink POJO state). */
    public static class Waiting {
        public EventRecord event;
        public long untilCaptured;
        public long untilReceived;
    }

    /** A closing marker sorts after a fix captured in the same millisecond. */
    private static final Comparator<Waiting> SAME_TIME_ORDER = Comparator
            .comparing((Waiting w) -> w.event.closesStay())
            .thenComparing(w -> w.event.eventId, Comparator.nullsFirst(Comparator.naturalOrder()));

    private final ValueState<Clock> clockState;
    private final MapState<Long, List<Waiting>> waiting;

    TripTimeline(RuntimeContext ctx) {
        clockState = ctx.getState(new ValueStateDescriptor<>("trip-clock", Types.POJO(Clock.class)));
        waiting = ctx.getMapState(new MapStateDescriptor<>(
                "trip-waiting", Types.LONG, Types.LIST(Types.POJO(Waiting.class))));
    }

    /**
     * Whether this event begins another replay of a trip that has been replayed before. A replay
     * runs in receipt order, so a step back in receipt time means it has started over.
     */
    boolean isNewReplay(EventRecord event) throws Exception {
        return event.replay && event.receivedAt != null && event.receivedAt < clock().received;
    }

    void clear() {
        clockState.clear();
        waiting.clear();
    }

    /** Moves the clocks. Every event of the trip counts, including those never passed to {@link #hold}. */
    void tick(EventRecord event) throws Exception {
        Clock clock = clock();
        clock.captured = Math.max(clock.captured, event.ts);
        if (event.receivedAt != null) {
            clock.received = Math.max(clock.received, event.receivedAt);
        }
        clockState.update(clock);
    }

    /** Queues an event for release in capture order. Call {@link #tick} with it first. */
    void hold(EventRecord event) throws Exception {
        Clock clock = clock();
        if (event.ts <= clock.releasedThrough) {
            return;
        }
        List<Waiting> sameTime = waiting.get(event.ts);
        if (sameTime == null) {
            sameTime = new ArrayList<>();
        }
        for (Waiting other : sameTime) {
            if (event.eventId != null && event.eventId.equals(other.event.eventId)) {
                return;
            }
        }
        Waiting entry = new Waiting();
        entry.event = event;
        entry.untilCaptured = clock.captured + ALLOWANCE_MS;
        entry.untilReceived = clock.received == NONE ? NONE : clock.received + ALLOWANCE_MS;
        sameTime.add(entry);
        sameTime.sort(SAME_TIME_ORDER);
        waiting.put(event.ts, sameTime);
        if (clock.firstWaiting == NONE || event.ts < clock.firstWaiting) {
            clock.firstWaiting = event.ts;
            clockState.update(clock);
        }
    }

    /** Removes and returns the events whose wait is over, in order. */
    List<EventRecord> release() throws Exception {
        return releaseThrough(NONE);
    }

    /** As {@link #release}, and also settles the time up to and including {@code ts} without waiting. */
    List<EventRecord> releaseThrough(long ts) throws Exception {
        Clock clock = clock();
        List<EventRecord> released = new ArrayList<>();
        if (clock.firstWaiting != NONE && isDue(clock.firstWaiting, ts, clock)) {
            releaseDue(ts, clock, released);
        }
        if (ts > clock.releasedThrough) {
            clock.releasedThrough = ts;
        } else if (released.isEmpty()) {
            return released;
        }
        clockState.update(clock);
        return released;
    }

    private void releaseDue(long cutShortThrough, Clock clock, List<EventRecord> released) throws Exception {
        List<Long> times = new ArrayList<>();
        waiting.keys().forEach(times::add);
        Collections.sort(times);
        clock.firstWaiting = NONE;
        for (long time : times) {
            if (!isDue(time, cutShortThrough, clock)) {
                clock.firstWaiting = time;
                return;
            }
            for (Waiting entry : waiting.get(time)) {
                released.add(entry.event);
            }
            waiting.remove(time);
            clock.releasedThrough = time;
        }
    }

    /**
     * Settles the time before {@code ts} if the clock is far enough past it and nothing earlier is
     * waiting. Later arrivals from before {@code ts} are then dropped.
     */
    boolean settleBefore(long ts) throws Exception {
        Clock clock = clock();
        if (clock.releasedThrough >= ts - 1) {
            return true;
        }
        boolean nothingEarlier = clock.firstWaiting == NONE || clock.firstWaiting >= ts;
        if (clock.captured < ts + ALLOWANCE_MS || !nothingEarlier) {
            return false;
        }
        clock.releasedThrough = ts - 1;
        clockState.update(clock);
        return true;
    }

    private boolean isDue(long time, long cutShortThrough, Clock clock) throws Exception {
        if (time <= cutShortThrough) {
            return true;
        }
        for (Waiting entry : waiting.get(time)) {
            if (clock.captured <= entry.untilCaptured
                    || (entry.untilReceived != NONE && clock.received <= entry.untilReceived)) {
                return false;
            }
        }
        return true;
    }

    private Clock clock() throws Exception {
        Clock clock = clockState.value();
        return clock != null ? clock : new Clock();
    }
}
