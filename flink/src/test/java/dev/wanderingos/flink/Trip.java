package dev.wanderingos.flink;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * Builds the events of one trip for a test, through the real envelope parser.
 *
 * <p>Times are minutes after the trip's start. Positions are metres east of {@link #LAT},
 * {@link #LON}. Each event is received one second after capture unless {@link #uploadedAt} says
 * otherwise.
 */
final class Trip {

    static final double LAT = 37.78;
    static final double LON = -122.41;

    private final String tripId;
    private final long startMs;
    private final List<EventRecord> events = new ArrayList<>();
    private String streamSessionId;
    private Double uploadMinute;

    Trip(String tripId) {
        this(tripId, TestSupport.T0);
    }

    Trip(String tripId, long startMs) {
        this.tripId = tripId;
        this.startMs = startMs;
    }

    /** Fixes that follow come from this location stream. */
    Trip stream(String sessionId) {
        streamSessionId = sessionId;
        return this;
    }

    /** Events that follow reach the server at this minute. */
    Trip uploadedAt(double minute) {
        uploadMinute = minute;
        return this;
    }

    Trip fix(double minute, double eastM) {
        return add("location_stream", minute, eastM, streamSessionId);
    }

    /** One fix a minute in the same place, both ends included. */
    Trip fixes(int fromMinute, int toMinute, double eastM) {
        for (int m = fromMinute; m <= toMinute; m++) {
            fix(m, eastM);
        }
        return this;
    }

    /** A photo with a location. Photos carry no stream id. */
    Trip photo(double minute, double eastM) {
        return add("photo", minute, eastM, null);
    }

    Trip event(String type, double minute) {
        return add(type, minute, null, null);
    }

    Trip eventAt(String type, double minute, double eastM) {
        return add(type, minute, eastM, null);
    }

    Trip end(double minute) {
        return event("trip_end", minute);
    }

    List<EventRecord> events() {
        return new ArrayList<>(events);
    }

    long at(double minute) {
        return startMs + Math.round(minute * 60_000);
    }

    String iso(double minute) {
        return Iso.formatMillis(at(minute));
    }

    private Trip add(String type, double minute, Double eastM, String session) {
        String eventId = UUID.nameUUIDFromBytes(
                (tripId + "|" + type + "|" + minute + "|" + events.size()).getBytes(StandardCharsets.UTF_8))
                .toString();
        long receivedAt = (uploadMinute == null ? at(minute) : at(uploadMinute)) + 1_000;
        String meta = eastM == null
                ? "{}"
                : "{\"latitude\":" + LAT + ",\"longitude\":" + TestSupport.lonPlusMeters(LAT, LON, eastM) + "}";
        String json = "{\"schema\":1,\"eventId\":\"" + eventId + "\",\"type\":\"" + type
                + "\",\"createdAt\":\"" + iso(minute) + "\",\"receivedAt\":\"" + Iso.formatMillis(receivedAt)
                + "\",\"tripId\":" + quoted(tripId) + ",\"streamSessionId\":" + quoted(session)
                + ",\"meta\":" + meta + "}";
        events.add(Envelopes.parse(json.getBytes(StandardCharsets.UTF_8)));
        return this;
    }

    private static String quoted(String s) {
        return s == null ? "null" : "\"" + s + "\"";
    }
}
