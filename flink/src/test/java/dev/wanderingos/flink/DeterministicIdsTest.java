package dev.wanderingos.flink;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DeterministicIdsTest {

    @Test
    void sameInputsAlwaysProduceTheSameId() {
        String a = DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.000Z");
        String b = DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.000Z");
        assertEquals(a, b, "replays must regenerate identical stay ids");
    }

    @Test
    void anyChangedComponentChangesTheId() {
        String base = DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.000Z");
        assertNotEquals(base, DeterministicIds.stayEventId("trip-2", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.000Z"));
        assertNotEquals(base, DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.001Z", "2026-06-03T18:15:00.000Z"));
        assertNotEquals(base, DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.001Z"));
    }

    @Test
    void shapeIsAUuidWithVersionNibble8() {
        String id = DeterministicIds.stayEventId("trip-1", "2026-06-03T18:00:00.000Z", "2026-06-03T18:15:00.000Z");
        assertTrue(id.matches("[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"),
                "expected UUID with version nibble 8 and IETF variant, got " + id);
    }
}
