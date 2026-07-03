package dev.wanderingos.flink;

import java.io.Serializable;

/**
 * One record bound for {@code wos.derived.v1}: the Kafka message key (tripId
 * per PRD §5.3, falling back to the stream key) plus the JSON payload — either
 * a canonical §3.2 {@code stay} envelope or a {@code live_stats.v1} record.
 */
public class DerivedRecord implements Serializable {

    private static final long serialVersionUID = 1L;

    public String key;
    public String json;

    public DerivedRecord() {}

    public DerivedRecord(String key, String json) {
        this.key = key;
        this.json = json;
    }

    @Override
    public String toString() {
        return "DerivedRecord{key=" + key + ", json=" + json + "}";
    }
}
