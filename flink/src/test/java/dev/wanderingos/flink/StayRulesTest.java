package dev.wanderingos.flink;

import com.fasterxml.jackson.databind.JsonNode;
import org.apache.flink.runtime.testutils.MiniClusterResourceConfiguration;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.test.junit5.MiniClusterExtension;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** What opens, extends and closes a stay, one rule per test. */
class StayRulesTest {

    @RegisterExtension
    static final MiniClusterExtension MINI_CLUSTER = new MiniClusterExtension(
            new MiniClusterResourceConfiguration.Builder()
                    .setNumberTaskManagers(1)
                    .setNumberSlotsPerTaskManager(2)
                    .build());

    private static List<JsonNode> staysOf(Trip trip) throws Exception {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        return TestSupport.stays(TestSupport.collect(
                StreamIntelligenceJob.buildPipeline(TestSupport.boundedEvents(env, trip.events()))));
    }

    private static void assertStay(JsonNode stay, String start, String end) {
        assertEquals(start, stay.get("meta").get("start").asText(), "start");
        assertEquals(end, stay.get("meta").get("end").asText(), "end");
    }

    private static double metersEastOfOrigin(JsonNode stay) {
        double lon = stay.get("meta").get("lon").asDouble();
        return Math.signum(lon - Trip.LON)
                * Geo.haversineMeters(Trip.LAT, Trip.LON, stay.get("meta").get("lat").asDouble(), lon);
    }

    @Test
    void silenceBetweenTwoFixesInOnePlaceIsOneStay() throws Exception {
        Trip trip = new Trip("sat-still").stream("S1")
                .fix(0, 0).fix(60, 40).fix(61, 400).fix(62, 500).end(90);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(60));
    }

    @Test
    void silenceThenAFixElsewhereLeavesTimeToWalkThere() throws Exception {
        // 300 m away after an hour. At walking pace the last 300 s were the walk.
        Trip trip = new Trip("left-unseen").stream("S1")
                .fix(0, 0).fix(60, 300).fix(61, 500).end(62);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        JsonNode meta = stays.get(0).get("meta");
        assertEquals(trip.iso(0), meta.get("start").asText());
        long end = Iso.parseMillis(meta.get("end").asText());
        assertEquals(trip.at(55), end, 2_000, "an hour less the 300 s walk");
        assertEquals(0, metersEastOfOrigin(stays.get(0)), 1);
    }

    @Test
    void silenceThatATripFillsIsNotAStay() throws Exception {
        // 8 km in 25 minutes without a fix: an underground ride.
        Trip trip = new Trip("subway").stream("S1")
                .fix(0, 0).fix(25, 8_000).fix(26, 8_400).end(27);

        assertTrue(staysOf(trip).isEmpty());
    }

    @Test
    void theCentreOfAStayIsWhereThePhoneWentQuiet() throws Exception {
        // The approach puts several fixes west of the spot and only one at it.
        Trip trip = new Trip("approach").stream("S1");
        for (int i = 0; i <= 10; i++) {
            trip.fix(i * 0.2, -120 + i * 12);
        }
        trip.fix(62, 100).fix(63, 400).end(64);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(62));
        assertEquals(0, metersEastOfOrigin(stays.get(0)), 15);
    }

    @Test
    void aNewStreamAfterASilenceStartsANewStay() throws Exception {
        Trip trip = new Trip("two-recordings")
                .stream("S1").fixes(0, 12, 0)
                .stream("S2").fixes(120, 135, 0)
                .end(136);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(2, stays.size(), "nothing was recorded between the two visits");
        assertStay(stays.get(0), trip.iso(0), trip.iso(12));
        assertStay(stays.get(1), trip.iso(120), trip.iso(135));
    }

    @Test
    void aStreamRestartedWithinMinutesKeepsTheStayWhole() throws Exception {
        Trip trip = new Trip("restarted")
                .stream("S1").fixes(0, 8, 0)
                .stream("S2").fixes(12, 20, 0)
                .end(21);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(20));
    }

    @Test
    void aPhotoTakenDuringTheSilenceKeepsTheStayWhole() throws Exception {
        Trip trip = new Trip("photo-at-table").stream("S1")
                .fix(0, 0).photo(30, 10).fix(60, 20).fix(61, 400).end(62);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(60));
    }

    @Test
    void aPhotoElsewhereDoesNotProveTheSilenceWasRecorded() throws Exception {
        // The stream was switched off at minute 12. Where the phone was until minute 90 is unknown.
        Trip trip = new Trip("stream-off").stream("S1")
                .fixes(0, 12, 0).photo(90, 1_000).end(91);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(12));
    }

    @Test
    void photosFarApartInTimeAreNotAStayWithoutAStream() throws Exception {
        Trip trip = new Trip("photos-only").photo(0, 0).photo(540, 5).end(541);

        assertTrue(staysOf(trip).isEmpty());
    }

    @Test
    void aPauseClosesTheStay() throws Exception {
        Trip trip = new Trip("paused").stream("S1")
                .fixes(0, 12, 0).event("trip_pause", 13)
                .event("trip_resume", 40).fixes(41, 55, 0)
                .end(56);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(2, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(12));
        assertStay(stays.get(1), trip.iso(41), trip.iso(55));
    }

    @Test
    void theEndOfTheTripClosesTheStay() throws Exception {
        Trip trip = new Trip("ended").stream("S1").fixes(0, 12, 0).end(40);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(12));
    }

    @Test
    void aMarkerWithALocationCountsAsAFixFirst() throws Exception {
        Trip trip = new Trip("ended-at-dinner").stream("S1")
                .fix(0, 0).eventAt("trip_end", 90, 15);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(90));
    }

    @Test
    void aFixFromTheMomentTheTripEndedStillCounts() throws Exception {
        // An imported trip ends at the time of its last photo. The ids sort either way.
        for (int i = 0; i < 6; i++) {
            Trip trip = new Trip("imported-" + i).photo(0, 0).photo(6, 10).photo(12, 5).end(12);

            List<JsonNode> stays = staysOf(trip);

            assertEquals(1, stays.size());
            assertStay(stays.get(0), trip.iso(0), trip.iso(12));
        }
    }

    @Test
    void anOpenStayIsHeldUntilSomethingClosesIt() throws Exception {
        Trip trip = new Trip("still-there").stream("S1").fixes(0, 30, 0);

        assertTrue(staysOf(trip).isEmpty(), "the traveler may still be there");
    }

    @Test
    void editsAndDeletesAreNotActivity() throws Exception {
        // Written the next day, while the phone still holds the trip's first minutes. Counted as
        // activity, either type would release the fixes before it at once, and the minutes the
        // phone sends afterwards would arrive too late for the stay.
        Trip trip = new Trip("edited").stream("S1").fixes(4, 8, 0);
        trip.event("event_edit", 1_500).event("event_delete", 1_501);
        trip.eventAt("event_edit", 1_502, 5_000);
        trip.uploadedAt(1_503).fixes(0, 3, 0).fixes(9, 14, 0).end(15);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(14));
    }

    @Test
    void aTripDeleteIsNotActivity() throws Exception {
        // The trip is deleted days later, while the phone still holds its first minutes. Counted
        // as activity, the delete would release the fixes before it at once, and the minutes the
        // phone sends afterwards would arrive too late for the stay.
        Trip trip = new Trip("deleted").stream("S1").fixes(4, 8, 0);
        trip.event("trip_delete", 5_000);
        trip.uploadedAt(5_001).fixes(0, 3, 0).fixes(9, 14, 0).end(15);

        List<JsonNode> stays = staysOf(trip);

        assertEquals(1, stays.size());
        assertStay(stays.get(0), trip.iso(0), trip.iso(14));
    }
}
