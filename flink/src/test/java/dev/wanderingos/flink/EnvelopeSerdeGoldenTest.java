package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Golden envelope serde tests (PRD §15, "golden fixtures ... parse forever").
 *
 * <p>Fixture provenance: see src/test/resources/fixtures/README.md — the
 * legacy-*.json files are byte-identical copies of the real captured v0.1.0
 * payloads in services/shared/fixtures/.
 */
class EnvelopeSerdeGoldenTest {

    private static final String IDFV = "D1A2B3C4-E5F6-4A5B-8C9D-0E1F2A3B4C5D";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static byte[] fixture(String name) throws IOException {
        try (InputStream in = EnvelopeSerdeGoldenTest.class.getResourceAsStream("/fixtures/" + name)) {
            assertNotNull(in, "missing fixture " + name);
            return in.readAllBytes();
        }
    }

    @Test
    void legacyLocationFixtureParsesWithLegacyGeoKeys() throws IOException {
        EventRecord r = Envelopes.parse(fixture("legacy-location.json"));
        assertNotNull(r);
        assertEquals("7C1D2E3F-4A5B-4C6D-8E9F-0A1B2C3D4E5F", r.eventId); // legacy "id" field
        assertEquals("location", r.type);
        assertEquals(Iso.parseMillis("2026-06-03T18:31:44.006Z"), r.ts);
        assertEquals(37.78392406041985, r.lat);
        assertEquals(-122.40103469417318, r.lon);
        assertTrue(r.isGeo());
        assertNull(r.tripId);
        assertEquals(IDFV, r.key, "untripped events key by meta.device.idfv");
    }

    @Test
    void legacyLocationStreamFixtureParses() throws IOException {
        EventRecord r = Envelopes.parse(fixture("legacy-location-stream.json"));
        assertNotNull(r);
        assertEquals("locationStream", r.type); // legacy type name retained verbatim
        assertEquals(37.78441512340012, r.lat);
        assertEquals(-122.40218734912345, r.lon);
        assertEquals(IDFV, r.key);
    }

    @Test
    void legacyNoteAndPhotoFixturesAreNotGeo() throws IOException {
        EventRecord note = Envelopes.parse(fixture("legacy-note.json"));
        assertNotNull(note);
        assertEquals("note", note.type);
        assertFalse(note.isGeo());
        assertEquals(IDFV, note.key);

        EventRecord photo = Envelopes.parse(fixture("legacy-photo.json"));
        assertNotNull(photo);
        assertEquals("photo", photo.type);
        assertFalse(photo.isGeo(), "photo without lat/lon in meta is not :Geo");
    }

    @Test
    void canonicalEnvelopeParsesWithCanonicalGeoKeysAndTripKey() throws IOException {
        EventRecord r = Envelopes.parse(fixture("canonical-location.json"));
        assertNotNull(r);
        assertEquals("7C1D2E3F-4A5B-4C6D-8E9F-0A1B2C3D4E5F", r.eventId);
        assertEquals(37.78392406041985, r.lat);
        assertEquals(-122.40103469417318, r.lon);
        assertEquals("A1B2C3D4-0000-4111-8222-333344445555", r.tripId);
        assertEquals(r.tripId, r.key, "tripped events key by tripId");
    }

    @Test
    void canonicalAndLegacyMetaKeysYieldTheSameCoordinates() throws IOException {
        EventRecord canonical = Envelopes.parse(fixture("canonical-location.json"));
        EventRecord legacyMeta = Envelopes.parse(fixture("canonical-location-legacy-meta.json"));
        assertNotNull(canonical);
        assertNotNull(legacyMeta);
        assertEquals(canonical.lat, legacyMeta.lat);
        assertEquals(canonical.lon, legacyMeta.lon);
        assertEquals(canonical.ts, legacyMeta.ts);
        assertEquals(canonical.key, legacyMeta.key);
    }

    @Test
    void malformedOrTimelessMessagesAreSkipped() {
        assertNull(Envelopes.parse("{not json".getBytes(StandardCharsets.UTF_8)));
        assertNull(Envelopes.parse("[1,2,3]".getBytes(StandardCharsets.UTF_8)));
        assertNull(Envelopes.parse("{\"type\":\"note\"}".getBytes(StandardCharsets.UTF_8)),
                "no createdAt -> no event time -> skip");
        assertNull(Envelopes.parse("{\"createdAt\":\"garbage\"}".getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    void halfACoordinateIsNotGeoAndMissingIdentityFallsBackToUntripped() {
        EventRecord r = Envelopes.parse(
                "{\"createdAt\":\"2026-06-03T18:00:00.000Z\",\"type\":\"note\",\"meta\":{\"lat\":37.78}}"
                        .getBytes(StandardCharsets.UTF_8));
        assertNotNull(r);
        assertFalse(r.isGeo());
        assertEquals("untripped", r.key, "no tripId, no device.idfv -> untripped");
    }

    @Test
    void stayEnvelopeGolden() throws IOException {
        String json = Envelopes.buildStayJson(
                "A1B2C3D4-0000-4111-8222-333344445555", "A1B2C3D4-0000-4111-8222-333344445555",
                37.7801234, -122.4101234,
                Iso.parseMillis("2026-06-03T18:00:00.000Z"), Iso.parseMillis("2026-06-03T18:15:00.000Z"));
        JsonNode n = MAPPER.readTree(json);

        assertEquals(1, n.get("schema").asInt());
        // Pinned forever: sha256(tripId|startIso|endIso) -> UUID, version nibble 8.
        assertEquals("b7f23452-e1c5-8cc2-809e-63847eff98db", n.get("eventId").asText());
        assertEquals('8', n.get("eventId").asText().charAt(14), "UUID version nibble must be 8");
        assertEquals("stay", n.get("type").asText());
        assertEquals("2026-06-03T18:00:00.000Z", n.get("createdAt").asText(), "createdAt = cluster start");
        assertTrue(n.get("tzOffsetMin").isNull());
        assertEquals("A1B2C3D4-0000-4111-8222-333344445555", n.get("tripId").asText());
        assertTrue(n.get("streamSessionId").isNull());
        assertTrue(n.get("text").isNull());
        assertEquals(37.7801234, n.get("meta").get("lat").asDouble());
        assertEquals(-122.4101234, n.get("meta").get("lon").asDouble());
        assertEquals("2026-06-03T18:00:00.000Z", n.get("meta").get("start").asText());
        assertEquals("2026-06-03T18:15:00.000Z", n.get("meta").get("end").asText());
        assertEquals(15, n.get("meta").get("durationMin").asLong());

        // A stay envelope must round-trip through our own parser as a :Geo event.
        EventRecord parsed = Envelopes.parse(json.getBytes(StandardCharsets.UTF_8));
        assertNotNull(parsed);
        assertEquals("stay", parsed.type);
        assertTrue(parsed.isGeo());
    }
}
