package dev.wanderingos.flink;

import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The whole job graph, Kafka source and sink included, built without a broker. */
class JobWiringTest {

    @Test
    void theKafkaSourceAndSinkAttachToTheJobGraph() {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();

        StreamIntelligenceJob.wire(env, JobConfig.resolve(new String[0], Map.of()));

        String plan = env.getExecutionPlan();
        assertTrue(plan.contains("wos.events.v1"), plan);
        assertTrue(plan.contains("wos.derived.v1"), plan);
    }

    @Test
    void eachRecordGoesToTheSinkTopicKeyedByTrip() {
        DerivedRecord record = new DerivedRecord("trip-é", "{\"tripId\":\"trip-é\"}");

        ProducerRecord<byte[], byte[]> written =
                StreamIntelligenceJob.recordSerializer("test-out").serialize(record, null, null);

        assertEquals("test-out", written.topic());
        assertArrayEquals("trip-é".getBytes(StandardCharsets.UTF_8), written.key());
        assertArrayEquals("{\"tripId\":\"trip-é\"}".getBytes(StandardCharsets.UTF_8), written.value());
    }
}
