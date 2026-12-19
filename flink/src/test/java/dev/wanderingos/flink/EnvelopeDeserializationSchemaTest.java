package dev.wanderingos.flink;

import org.apache.flink.util.Collector;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class EnvelopeDeserializationSchemaTest {

    private static final String EVENT = "{\"schema\":1,\"eventId\":\"e1\",\"type\":\"location_stream\","
            + "\"createdAt\":\"2026-06-03T18:00:00.000Z\",\"receivedAt\":\"2026-06-03T18:01:02.003Z\","
            + "\"tripId\":\"t1\",\"streamSessionId\":\"s1\",\"meta\":{\"lat\":1.5,\"lon\":2.5}}";

    private static ConsumerRecord<byte[], byte[]> message(String json) {
        return new ConsumerRecord<>("wos.events.v1", 0, 0L, null,
                json == null ? null : json.getBytes(StandardCharsets.UTF_8));
    }

    private static List<EventRecord> read(ConsumerRecord<byte[], byte[]> message) {
        List<EventRecord> read = new ArrayList<>();
        new EnvelopeDeserializationSchema().deserialize(message, new Collector<>() {
            @Override
            public void collect(EventRecord record) {
                read.add(record);
            }

            @Override
            public void close() {}
        });
        return read;
    }

    @Test
    void readsTheStreamAndReceiptTime() {
        EventRecord event = read(message(EVENT)).get(0);

        assertEquals("s1", event.streamSessionId);
        assertEquals(Iso.parseMillis("2026-06-03T18:01:02.003Z"), event.receivedAt);
        assertFalse(event.replay);
    }

    @Test
    void theReplayHeaderGivesAnEventItsOwnState() {
        ConsumerRecord<byte[], byte[]> replayed = message(EVENT);
        replayed.headers().add("wos-replay", "true".getBytes(StandardCharsets.UTF_8));

        EventRecord live = read(message(EVENT)).get(0);
        EventRecord copy = read(replayed).get(0);

        assertTrue(copy.replay);
        assertEquals(live.key, copy.key);
        assertNotEquals(live.stateKey(), copy.stateKey());
    }

    @Test
    void anUnreadableReceiptTimeIsLeftOut() {
        assertNull(read(message(EVENT.replace("2026-06-03T18:01:02.003Z", "yesterday"))).get(0).receivedAt);
    }

    @Test
    void malformedAndEmptyMessagesAreSkipped() {
        assertTrue(read(message("{not json")).isEmpty());
        assertTrue(read(message(null)).isEmpty());
    }
}
