package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.util.Map;

/**
 * JSON serde for §3.2 envelopes plus builders for the two derived-record
 * shapes the job writes to {@code wos.derived.v1}.
 *
 * <p><b>Input tolerance.</b> The bus carries canonical envelopes, but the meta
 * object is passed through verbatim by the produce λ, so geo coordinates show
 * up under both the canonical {@code lat}/{@code lon} keys and the legacy
 * v0.1.0 {@code latitude}/{@code longitude} keys. We also accept the raw
 * v0.1.0 wire shape itself ({@code id}/{@code metadata}) so replays of very
 * old archives keep working. Records missing {@code createdAt} (or entirely
 * malformed) are skipped — the archiver, not this job, is the system of
 * record.
 */
public final class Envelopes {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private Envelopes() {}

    /** @return the flattened record, or null when the message cannot carry event time. */
    public static EventRecord parse(byte[] json) {
        JsonNode root;
        try {
            root = MAPPER.readTree(json);
        } catch (Exception e) {
            return null;
        }
        if (root == null || !root.isObject()) {
            return null;
        }

        String createdAt = text(root, "createdAt");
        if (createdAt == null) {
            return null;
        }
        long ts;
        try {
            ts = Iso.parseMillis(createdAt);
        } catch (RuntimeException e) {
            return null;
        }

        String eventId = firstText(root, "eventId", "id"); // "id" = legacy v0.1.0 wire shape
        String type = text(root, "type");
        String tripId = text(root, "tripId");

        JsonNode meta = root.get("meta");
        if (meta == null || meta.isNull()) {
            meta = root.get("metadata"); // legacy v0.1.0 wire shape
        }

        Double lat = null;
        Double lon = null;
        String deviceId = null;
        if (meta != null && meta.isObject()) {
            lat = firstNumber(meta, "lat", "latitude");
            lon = firstNumber(meta, "lon", "longitude");
            JsonNode device = meta.get("device");
            if (device != null && device.isObject()) {
                deviceId = text(device, "idfv");
            }
        }
        if (lat == null || lon == null) { // half a coordinate is not :Geo
            lat = null;
            lon = null;
        }

        String key = tripId != null ? tripId : (deviceId != null ? deviceId : EventRecord.UNTRIPPED);
        EventRecord event = new EventRecord(key, eventId, type, tripId, ts, lat, lon);
        event.streamSessionId = text(root, "streamSessionId");
        event.receivedAt = millisOrNull(text(root, "receivedAt"));
        return event;
    }

    private static Long millisOrNull(String iso) {
        try {
            return iso == null ? null : Iso.parseMillis(iso);
        } catch (RuntimeException e) {
            return null;
        }
    }

    /**
     * Canonical §3.2 {@code stay} envelope (PRD §11.1). Deterministic eventId —
     * see {@link DeterministicIds#stayEventId}.
     *
     * @param tripId  the trip the stay belongs to, or null when untripped
     * @param key     the stream key, used as the id scope when tripId is null
     */
    public static String buildStayJson(String tripId, String key, double centroidLat, double centroidLon,
                                       long startMs, long endMs) {
        String startIso = Iso.formatMillis(startMs);
        String endIso = Iso.formatMillis(endMs);
        String scope = tripId != null ? tripId : key;

        ObjectNode root = MAPPER.createObjectNode();
        root.put("schema", 1);
        root.put("eventId", DeterministicIds.stayEventId(scope, startIso, endIso));
        root.put("type", "stay");
        root.put("createdAt", startIso);
        root.putNull("tzOffsetMin");
        if (tripId != null) {
            root.put("tripId", tripId);
        } else {
            root.putNull("tripId");
        }
        root.putNull("streamSessionId");
        root.putNull("text");
        ObjectNode meta = root.putObject("meta");
        meta.put("lat", centroidLat);
        meta.put("lon", centroidLon);
        meta.put("start", startIso);
        meta.put("end", endIso);
        meta.put("durationMin", Math.round((endMs - startMs) / 60_000.0));
        return root.toString();
    }

    /** {@code live_stats.v1} record (PRD §11.1 live stats — not a §3.2 envelope). */
    public static String buildLiveStatsJson(String tripId, long windowEndMs, double kmSoFar,
                                            Double paceMinPerKm, Map<String, Long> countsByType) {
        ObjectNode root = MAPPER.createObjectNode();
        root.put("schema", "live_stats.v1");
        root.put("tripId", tripId);
        root.put("windowEnd", Iso.formatMillis(windowEndMs));
        root.put("kmSoFar", round(kmSoFar, 3));
        if (paceMinPerKm != null) {
            root.put("paceMinPerKm", round(paceMinPerKm, 2));
        } else {
            root.putNull("paceMinPerKm");
        }
        ObjectNode counts = root.putObject("counts");
        countsByType.forEach(counts::put);
        return root.toString();
    }

    private static double round(double v, int places) {
        double f = Math.pow(10, places);
        return Math.round(v * f) / f;
    }

    private static String text(JsonNode node, String field) {
        JsonNode v = node.get(field);
        return v != null && v.isTextual() ? v.asText() : null;
    }

    private static String firstText(JsonNode node, String... fields) {
        for (String f : fields) {
            String v = text(node, f);
            if (v != null) {
                return v;
            }
        }
        return null;
    }

    private static Double firstNumber(JsonNode node, String... fields) {
        for (String f : fields) {
            JsonNode v = node.get(f);
            if (v != null && v.isNumber()) {
                return v.asDouble();
            }
        }
        return null;
    }
}
