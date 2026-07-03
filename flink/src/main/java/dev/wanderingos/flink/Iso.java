package dev.wanderingos.flink;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;

/**
 * ISO-8601 helpers with a <em>stable</em> output format.
 *
 * <p>Stay eventIds are derived from formatted start/end instants
 * (sha256(tripId|startIso|endIso)), so formatting must be deterministic across
 * JVMs and replays: always UTC, always exactly three fractional digits.
 */
public final class Iso {

    private static final DateTimeFormatter MILLIS_UTC =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    private Iso() {}

    /** Parses an ISO-8601 instant ({@code ...Z} or offset form) to epoch millis. */
    public static long parseMillis(String iso) {
        try {
            return Instant.parse(iso).toEpochMilli();
        } catch (RuntimeException e) {
            // Offset form, e.g. 2026-06-03T11:31:44.006-07:00
            return OffsetDateTime.parse(iso).toInstant().toEpochMilli();
        }
    }

    /** Formats epoch millis as e.g. {@code 2026-06-03T18:31:44.006Z} (always 3 fraction digits). */
    public static String formatMillis(long epochMillis) {
        return MILLIS_UTC.format(Instant.ofEpochMilli(epochMillis));
    }
}
