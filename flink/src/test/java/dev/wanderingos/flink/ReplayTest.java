package dev.wanderingos.flink;

import org.apache.flink.configuration.Configuration;
import org.apache.flink.configuration.PipelineOptions;
import org.apache.flink.configuration.StateBackendOptions;
import org.apache.flink.runtime.testutils.MiniClusterResourceConfiguration;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.test.junit5.MiniClusterExtension;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The same events give the same records, whenever and however fast they arrive. */
class ReplayTest {

    private static final long DAY_MS = 24 * 3_600_000L;

    @RegisterExtension
    static final MiniClusterExtension MINI_CLUSTER = new MiniClusterExtension(
            new MiniClusterResourceConfiguration.Builder()
                    .setNumberTaskManagers(1)
                    .setNumberSlotsPerTaskManager(2)
                    .build());

    /** Watermarks move with every event, as they do when events trickle in during a trip. */
    private static List<DerivedRecord> live(List<EventRecord> arrival) throws Exception {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        return TestSupport.collect(StreamIntelligenceJob.buildPipeline(TestSupport.boundedEvents(env, arrival)));
    }

    /** One watermark after the last event, as in a replay that finishes within seconds. */
    private static List<DerivedRecord> replay(List<EventRecord> arrival) throws Exception {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        return TestSupport.collect(StreamIntelligenceJob.buildPipeline(TestSupport.eventsAtOnce(env, arrival)));
    }

    private static List<EventRecord> concat(List<EventRecord> first, List<EventRecord> second) {
        List<EventRecord> all = new ArrayList<>(first);
        all.addAll(second);
        return all;
    }

    private static List<EventRecord> newerTrip() {
        return new Trip("newer", TestSupport.T0 + 30 * DAY_MS).stream("N1")
                .fixes(0, 15, 0).fix(16, 400).end(30).events();
    }

    /** Coffee, a walk, a long silent sit, a pause, and dinner. Events are in capture order. */
    private static Trip dayOut(String tripId) {
        return new Trip(tripId)
                .event("trip_start", 0).stream("S1")
                .fixes(1, 7, 0).event("note", 7.5).fixes(8, 14, 0)
                .fix(16, 200).fix(18, 350).fix(20, 500)
                .photo(45, 510).fix(80, 900).fix(81, 1_000).fix(82, 1_200)
                .fixes(83, 89, 1_200).event("trip_pause", 90)
                .event("trip_resume", 130).stream("S2")
                .fixes(131, 145, 1_200).fix(147, 1_500).fix(149, 1_800)
                .eventAt("trip_end", 200, 1_810);
    }

    @Test
    void anOlderTripAfterANewerOneLosesNothing() throws Exception {
        List<EventRecord> older = dayOut("older").events();

        List<DerivedRecord> alone = TestSupport.ofTrip("older", live(older));
        List<DerivedRecord> afterNewer = TestSupport.ofTrip("older", live(concat(newerTrip(), older)));

        assertEquals(4, TestSupport.stays(alone).size(), "coffee, the silent sit, after the pause, dinner");
        assertEquals(TestSupport.sortedJson(alone), TestSupport.sortedJson(afterNewer));
    }

    @Test
    void aFastReplayMatchesTheLiveRun() throws Exception {
        List<EventRecord> trip = dayOut("same").events();

        List<DerivedRecord> live = TestSupport.ofTrip("same", live(trip));
        List<DerivedRecord> replayed = TestSupport.ofTrip("same", replay(concat(newerTrip(), trip)));

        assertEquals(4, TestSupport.stays(live).size());
        assertEquals(TestSupport.sortedJson(live), TestSupport.sortedJson(replayed));
    }

    @Test
    void twoVisitsStayTwoInAReplay() throws Exception {
        Trip trip = new Trip("revisit")
                .stream("S1").fixes(0, 12, 0)
                .stream("S2").fixes(60, 75, 0).end(76);

        List<DerivedRecord> live = live(trip.events());
        List<DerivedRecord> replayed = replay(trip.events());

        assertEquals(2, TestSupport.stays(live).size());
        assertEquals(TestSupport.sortedJson(live), TestSupport.sortedJson(replayed));
    }

    @Test
    void duplicatesAndReorderingWithinTheAllowanceChangeNothing() throws Exception {
        List<EventRecord> inOrder = new ArrayList<>();
        List<EventRecord> disturbed = new ArrayList<>();
        for (int seed = 0; seed < 40; seed++) {
            List<EventRecord> trip = randomTrip("random-" + seed, new Random(seed));
            inOrder.addAll(trip);
            disturbed.addAll(disturb(trip, new Random(1_000 + seed)));
        }

        List<DerivedRecord> expected = live(inOrder);

        assertTrue(TestSupport.stays(expected).size() > 40, "the random trips contain stays");
        assertEquals(TestSupport.sortedJson(expected), TestSupport.sortedJson(live(disturbed)));
        assertEquals(TestSupport.sortedJson(expected), TestSupport.sortedJson(replay(disturbed)));
    }

    @Test
    void aReplayDuringOrAfterTheTripEmitsItsStaysAgain() throws Exception {
        List<EventRecord> trip = dayOut("again").events();
        List<EventRecord> morning = trip.subList(0, 25);
        List<EventRecord> afternoon = trip.subList(25, trip.size());
        List<String> once = TestSupport.sortedJson(live(trip));

        // The trip is replayed in the middle of the live run, then twice more after it.
        List<EventRecord> arrival = concat(morning, replayed(trip));
        arrival.addAll(afternoon);
        arrival.addAll(replayed(trip));
        arrival.addAll(replayed(trip));

        List<String> expected = new ArrayList<>();
        for (int copy = 0; copy < 4; copy++) {
            expected.addAll(once);
        }
        Collections.sort(expected);
        assertEquals(expected, TestSupport.sortedJson(live(arrival)));
    }

    @Test
    void serializedStateGivesTheSameRecords() throws Exception {
        List<EventRecord> trip = dayOut("rocks").events();
        Configuration rocksDb = new Configuration();
        rocksDb.set(StateBackendOptions.STATE_BACKEND, "rocksdb");
        rocksDb.set(PipelineOptions.GENERIC_TYPES, false);
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment(rocksDb);

        List<DerivedRecord> records = TestSupport.collect(
                StreamIntelligenceJob.buildPipeline(TestSupport.boundedEvents(env, concat(newerTrip(), trip))));

        assertEquals(TestSupport.sortedJson(live(trip)),
                TestSupport.sortedJson(TestSupport.ofTrip("rocks", records)));
    }

    /** The copies {@code just replay} sends, which are in receipt order. */
    private static List<EventRecord> replayed(List<EventRecord> events) {
        List<EventRecord> copies = new ArrayList<>();
        for (EventRecord e : events) {
            EventRecord copy = new EventRecord(e.key, e.eventId, e.type, e.tripId, e.ts, e.lat, e.lon);
            copy.streamSessionId = e.streamSessionId;
            copy.receivedAt = e.receivedAt;
            copy.replay = true;
            copies.add(copy);
        }
        copies.sort(Comparator.comparing(e -> e.receivedAt));
        return copies;
    }

    @Test
    void lateAndRepeatedEventsDoNotReopenAClosedStay() throws Exception {
        Trip trip = new Trip("closed").stream("S1").fixes(0, 12, 0).fix(13, 400).fix(20, 900).fix(21, 950);
        List<EventRecord> repeats = trip.events().subList(0, 13);
        List<EventRecord> arrival = trip.events();
        arrival.addAll(repeats);
        arrival.addAll(new Trip("closed").stream("S1").uploadedAt(22).fix(14.5, 0).fix(5.5, 3_000).events());
        arrival.addAll(new Trip("closed").end(40).events());

        List<DerivedRecord> records = live(arrival);

        assertEquals(1, TestSupport.stays(records).size());
        assertEquals(trip.iso(12).substring(0, 17),
                TestSupport.stays(records).get(0).get("meta").get("end").asText().substring(0, 17));
    }

    @Test
    void anOfflineBacklogIsPutInOrder() throws Exception {
        // Recorded without a signal. The app then sends the fixes first and everything else after.
        Trip inOrder = new Trip("offline").uploadedAt(600).event("trip_start", 0)
                .stream("S1").fixes(0, 12, 0).event("trip_pause", 13)
                .event("trip_resume", 60).fixes(61, 75, 0).photo(76, 20).fix(77, 500).end(80);
        List<EventRecord> fixesFirst = new ArrayList<>();
        List<EventRecord> theRest = new ArrayList<>();
        for (EventRecord e : inOrder.events()) {
            ("location_stream".equals(e.type) ? fixesFirst : theRest).add(e);
        }

        List<DerivedRecord> records = live(concat(fixesFirst, theRest));

        assertEquals(2, TestSupport.stays(records).size(), "the pause between them still counts");
        assertEquals(TestSupport.sortedJson(live(inOrder.events())), TestSupport.sortedJson(records));
    }

    @Test
    void eventsWithNeitherTripNorDeviceProduceNothing() throws Exception {
        Trip strays = new Trip(null).stream("S1").fixes(0, 20, 0).end(21);

        assertTrue(live(strays.events()).isEmpty(), "their order in Kafka is not repeatable");
    }

    /** Walks, dense dwells, silent dwells, stream restarts and pauses in random order. */
    private static List<EventRecord> randomTrip(String tripId, Random random) {
        Trip trip = new Trip(tripId, TestSupport.T0 - random.nextInt(400) * DAY_MS).event("trip_start", 0);
        double minute = 0.5;
        double east = 0;
        int session = 0;
        trip.stream("S0");
        for (int leg = 0; leg < 12; leg++) {
            switch (random.nextInt(5)) {
                case 0:
                    for (int i = 0; i < 20; i++) {
                        trip.fix(minute += 0.3, east += 25);
                    }
                    break;
                case 1:
                    for (int i = 0; i < 15; i++) {
                        trip.fix(minute += 1, east + random.nextInt(60) - 30);
                    }
                    break;
                case 2:
                    trip.fix(minute += 1, east);
                    trip.fix(minute += 15 + random.nextInt(120), east += random.nextInt(400));
                    break;
                case 3:
                    trip.stream("S" + ++session);
                    trip.fix(minute += random.nextInt(30), east);
                    break;
                default:
                    trip.event("note", minute += 0.5);
                    trip.event("trip_pause", minute += 0.5).event("trip_resume", minute += random.nextInt(40));
            }
        }
        return trip.end(minute + 1).events();
    }

    /** Delays some events by under five minutes of trip time and repeats others. trip_end stays last. */
    private static List<EventRecord> disturb(List<EventRecord> trip, Random random) {
        List<EventRecord> body = trip.subList(0, trip.size() - 1);
        List<long[]> order = new ArrayList<>();
        for (int i = 0; i < body.size(); i++) {
            order.add(new long[] {body.get(i).ts + random.nextInt(299_000), i});
            if (random.nextInt(10) == 0) {
                order.add(new long[] {body.get(i).ts + random.nextInt(3_600_000), i});
            }
        }
        Collections.sort(order, (a, b) -> Long.compare(a[0], b[0]));
        List<EventRecord> disturbed = new ArrayList<>();
        for (long[] entry : order) {
            disturbed.add(body.get((int) entry[1]));
        }
        disturbed.add(trip.get(trip.size() - 1));
        return disturbed;
    }
}
