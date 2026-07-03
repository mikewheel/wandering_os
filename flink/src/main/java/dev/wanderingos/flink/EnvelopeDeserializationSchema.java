package dev.wanderingos.flink;

import org.apache.flink.api.common.serialization.DeserializationSchema;
import org.apache.flink.api.common.typeinfo.TypeInformation;

/**
 * Kafka value deserializer for {@code wos.events.v1}. Malformed messages
 * deserialize to null and are silently skipped (the default
 * {@code deserialize(byte[], Collector)} only collects non-null values) —
 * poison messages must never wedge the job; the archiver keeps the bytes.
 */
public class EnvelopeDeserializationSchema implements DeserializationSchema<EventRecord> {

    private static final long serialVersionUID = 1L;

    @Override
    public EventRecord deserialize(byte[] message) {
        return Envelopes.parse(message);
    }

    @Override
    public boolean isEndOfStream(EventRecord nextElement) {
        return false;
    }

    @Override
    public TypeInformation<EventRecord> getProducedType() {
        return TypeInformation.of(EventRecord.class);
    }
}
