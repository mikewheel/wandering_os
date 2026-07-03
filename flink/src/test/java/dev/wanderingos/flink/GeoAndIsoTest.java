package dev.wanderingos.flink;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class GeoAndIsoTest {

    @Test
    void haversineKnownDistanceSfToLa() {
        // SF (37.7749, -122.4194) to LA (34.0522, -118.2437) ≈ 559 km great-circle.
        double d = Geo.haversineMeters(37.7749, -122.4194, 34.0522, -118.2437);
        assertTrue(d > 557_000 && d < 561_000, "got " + d);
    }

    @Test
    void haversineZeroAndSymmetry() {
        assertEquals(0.0, Geo.haversineMeters(37.78, -122.41, 37.78, -122.41));
        double ab = Geo.haversineMeters(37.78, -122.41, 37.781, -122.412);
        double ba = Geo.haversineMeters(37.781, -122.412, 37.78, -122.41);
        assertEquals(ab, ba, 1e-9);
    }

    @Test
    void isoRoundTripsFixtureTimestampsExactly() {
        String iso = "2026-06-03T18:31:44.006Z";
        assertEquals(iso, Iso.formatMillis(Iso.parseMillis(iso)));
    }

    @Test
    void isoAlwaysEmitsThreeFractionDigits() {
        assertEquals("2026-06-03T18:00:00.000Z", Iso.formatMillis(Iso.parseMillis("2026-06-03T18:00:00Z")));
    }

    @Test
    void isoParsesOffsetForms() {
        assertEquals(Iso.parseMillis("2026-06-03T18:31:44.006Z"),
                Iso.parseMillis("2026-06-03T11:31:44.006-07:00"));
    }
}
