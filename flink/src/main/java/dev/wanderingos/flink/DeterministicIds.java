package dev.wanderingos.flink;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * Deterministic eventIds for derived events (PRD §11.1).
 *
 * <p>A stay's identity is a pure function of what it describes —
 * {@code sha256(tripId|startIso|endIso)} truncated to 128 bits, with the UUID
 * version nibble set to {@code 8} (custom/experimental per RFC 9562) and the
 * standard IETF variant bits. Replaying a trip through the topic therefore
 * regenerates byte-identical stay ids, and the idempotent downstream consumers
 * (graph-writer, live-publisher) never see a duplicate stay.
 */
public final class DeterministicIds {

    private DeterministicIds() {}

    /**
     * @param tripScope tripId when the trip is known, otherwise the stream key
     *                  (deviceId / "untripped") so ids stay unique per key
     */
    public static String stayEventId(String tripScope, String startIso, String endIso) {
        byte[] digest = sha256(tripScope + "|" + startIso + "|" + endIso);
        byte[] b = new byte[16];
        System.arraycopy(digest, 0, b, 0, 16);
        b[6] = (byte) ((b[6] & 0x0F) | 0x80); // version nibble = 8
        b[8] = (byte) ((b[8] & 0x3F) | 0x80); // RFC variant = 10xx
        return formatUuid(b);
    }

    private static byte[] sha256(String s) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static String formatUuid(byte[] b) {
        StringBuilder sb = new StringBuilder(36);
        for (int i = 0; i < 16; i++) {
            if (i == 4 || i == 6 || i == 8 || i == 10) {
                sb.append('-');
            }
            sb.append(Character.forDigit((b[i] >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b[i] & 0xF, 16));
        }
        return sb.toString();
    }
}
