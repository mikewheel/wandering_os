package dev.wanderingos.flink;

import java.io.Serializable;

/**
 * The parts of an event envelope that the operators need. Public fields and a no-argument
 * constructor make it a Flink POJO, which serializes without Kryo.
 */
public class EventRecord implements Serializable {

    private static final long serialVersionUID = 1L;

    /** Key of events with neither a trip nor a device id. */
    public static final String UNTRIPPED = "untripped";

    /** The trip id, or the device id for an event without a trip, or {@link #UNTRIPPED}. */
    public String key;
    public String eventId;
    public String type;
    /** Null for an event without a trip. */
    public String tripId;
    /** Capture time: the phone's {@code createdAt} in epoch milliseconds. */
    public long ts;
    /** Null unless the event carries both coordinates. */
    public Double lat;
    public Double lon;
    /** Id of the location stream that recorded this fix. Null for every other event. */
    public String streamSessionId;
    /** When the server received the event, in epoch milliseconds. Null if unknown. */
    public Long receivedAt;
    /** Whether {@code just replay} sent this copy. */
    public boolean replay;

    public EventRecord() {}

    public EventRecord(String key, String eventId, String type, String tripId, long ts, Double lat, Double lon) {
        this.key = key;
        this.eventId = eventId;
        this.type = type;
        this.tripId = tripId;
        this.ts = ts;
        this.lat = lat;
        this.lon = lon;
    }

    public boolean isGeo() {
        return lat != null && lon != null;
    }

    public boolean isTripEnd() {
        return "trip_end".equals(type);
    }

    /** Whether the traveler marked a break here, which ends any stay in progress. */
    public boolean closesStay() {
        return isTripEnd() || "trip_pause".equals(type);
    }

    /**
     * Whether the event tells something about the traveler at its capture time. Leaves out:
     *
     * <ul>
     *   <li>{@code event_edit} and {@code event_delete}, which describe other events
     *   <li>{@code trip_delete}, which describes the whole trip and is often sent days after it,
     *       so that counting its capture time would release the trip's waiting events at once
     *   <li>events with neither a trip nor a device id, which Kafka spreads over all partitions, so
     *       that their order differs from run to run
     * </ul>
     */
    public boolean isActivity() {
        return !"event_edit".equals(type) && !"event_delete".equals(type) && !"trip_delete".equals(type)
                && !UNTRIPPED.equals(key);
    }

    /**
     * Key for operator state. Replayed events have their own state, so replaying a trip produces
     * its records again and leaves a trip in progress undisturbed.
     */
    public String stateKey() {
        return replay ? "replay:" + key : key;
    }

    @Override
    public String toString() {
        return "EventRecord{key=" + key + ", eventId=" + eventId + ", type=" + type
                + ", tripId=" + tripId + ", ts=" + Iso.formatMillis(ts)
                + ", lat=" + lat + ", lon=" + lon + ", streamSessionId=" + streamSessionId
                + ", receivedAt=" + (receivedAt == null ? null : Iso.formatMillis(receivedAt))
                + ", replay=" + replay + "}";
    }
}
