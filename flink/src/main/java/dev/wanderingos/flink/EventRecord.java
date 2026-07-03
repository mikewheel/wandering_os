package dev.wanderingos.flink;

import java.io.Serializable;

/**
 * Flattened view of a §3.2 envelope — only what the operators need, shaped as
 * a Flink POJO (public no-arg constructor + public fields) so it serializes
 * without Kryo fallback.
 */
public class EventRecord implements Serializable {

    private static final long serialVersionUID = 1L;

    /** Stream key: {@code tripId ?? meta.device.idfv ?? "untripped"}. */
    public String key;
    public String eventId;
    public String type;
    /** May be null (untripped events). */
    public String tripId;
    /** Event time: {@code createdAt} as epoch millis (device capture time, authoritative). */
    public long ts;
    /** Non-null only for :Geo envelopes (meta carries lat/lon in either key style). */
    public Double lat;
    public Double lon;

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

    @Override
    public String toString() {
        return "EventRecord{key=" + key + ", eventId=" + eventId + ", type=" + type
                + ", tripId=" + tripId + ", ts=" + Iso.formatMillis(ts)
                + ", lat=" + lat + ", lon=" + lon + "}";
    }
}
