package dev.wanderingos.flink;

import org.apache.flink.api.common.typeinfo.TypeInformation;
import org.apache.flink.connector.kafka.source.reader.deserializer.KafkaRecordDeserializationSchema;
import org.apache.flink.util.Collector;
import org.apache.kafka.clients.consumer.ConsumerRecord;

/**
 * Reads events from {@code wos.events.v1}. Skips malformed messages, because one of them must not
 * stop the job and the archive keeps the original bytes.
 */
public class EnvelopeDeserializationSchema implements KafkaRecordDeserializationSchema<EventRecord> {

    private static final long serialVersionUID = 1L;

    /** Header that {@code just replay} puts on every event it sends. */
    public static final String REPLAY_HEADER = "wos-replay";

    @Override
    public void deserialize(ConsumerRecord<byte[], byte[]> message, Collector<EventRecord> out) {
        EventRecord event = Envelopes.parse(message.value());
        if (event == null) {
            return;
        }
        event.replay = message.headers().lastHeader(REPLAY_HEADER) != null;
        out.collect(event);
    }

    @Override
    public TypeInformation<EventRecord> getProducedType() {
        return TypeInformation.of(EventRecord.class);
    }
}
