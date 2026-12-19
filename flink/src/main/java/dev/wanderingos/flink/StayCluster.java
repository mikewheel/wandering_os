package dev.wanderingos.flink;

/**
 * Consecutive fixes within {@link #RADIUS_M} of their average position (Flink POJO state). A cluster
 * that lasts {@link #MIN_DURATION_MS} is a stay.
 *
 * <p>The app sends a fix when the phone moves and nothing while it rests, so a gap between two fixes
 * of one location stream is time spent at the first of them, less the time needed to reach the
 * second.
 */
public class StayCluster {

    public static final double RADIUS_M = 150.0;
    public static final int MIN_DURATION_MIN = 10;
    public static final long MIN_DURATION_MS = MIN_DURATION_MIN * 60_000L;
    /** Longest gap between fixes that can pass without a location stream running. */
    public static final long MAX_UNRECORDED_GAP_MS = 10 * 60_000L;
    /** Assumed speed to the next fix: a slow walk, which puts most departures a little early. */
    public static final double WALKING_M_PER_S = 1.0;

    private static final long MINUTE_MS = 60_000L;

    public double sumLat;
    public double sumLon;
    /** Number of positions in the sums. */
    public long weight;
    public long startTs;
    public long endTs;

    public double lastLat;
    public double lastLon;
    public long lastFixTs;
    /** The last location stream seen on the trip, null before the first. */
    public String streamSessionId;

    public StayCluster() {}

    static StayCluster startingAt(EventRecord fix, String streamSessionId) {
        StayCluster cluster = new StayCluster();
        cluster.startTs = fix.ts;
        cluster.streamSessionId = streamSessionId;
        cluster.add(fix);
        return cluster;
    }

    void add(EventRecord fix) {
        sumLat += fix.lat;
        sumLon += fix.lon;
        weight += 1;
        endTs = fix.ts;
        lastLat = fix.lat;
        lastLon = fix.lon;
        lastFixTs = fix.ts;
        if (fix.streamSessionId != null) {
            streamSessionId = fix.streamSessionId;
        }
    }

    /**
     * Whether the phone was not recording between the last fix and this one: a long gap with no
     * stream seen so far, or one that ends with a different stream.
     */
    boolean isRecordingBreak(EventRecord fix) {
        boolean streamKnown = streamSessionId != null
                && (fix.streamSessionId == null || fix.streamSessionId.equals(streamSessionId));
        return !streamKnown && fix.ts - lastFixTs > MAX_UNRECORDED_GAP_MS;
    }

    /**
     * Counts the gap before {@code next} as time at the last fix, keeping back enough to walk from
     * there. Only a fix of the same stream proves that the phone was recording all along.
     */
    void restUntilDepartureFor(EventRecord next) {
        if (next.streamSessionId == null || !next.streamSessionId.equals(streamSessionId)) {
            return;
        }
        double meters = Geo.haversineMeters(lastLat, lastLon, next.lat, next.lon);
        long departure = next.ts - (long) Math.ceil(meters / WALKING_M_PER_S) * 1_000L;
        if (departure <= lastFixTs) {
            return;
        }
        // Each full minute at rest weighs as much as a fix, which puts the average position at the
        // resting place and not on the path that led there.
        long minutes = (departure - lastFixTs) / MINUTE_MS;
        sumLat += lastLat * minutes;
        sumLon += lastLon * minutes;
        weight += minutes;
        endTs = departure;
    }

    boolean contains(EventRecord fix) {
        return Geo.haversineMeters(centroidLat(), centroidLon(), fix.lat, fix.lon) <= RADIUS_M;
    }

    boolean isStay() {
        return endTs - startTs >= MIN_DURATION_MS;
    }

    double centroidLat() {
        return sumLat / weight;
    }

    double centroidLon() {
        return sumLon / weight;
    }
}
