package dev.wanderingos.flink;

import org.apache.flink.api.dag.Transformation;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.streaming.api.lineage.LineageDataset;
import org.apache.flink.streaming.api.lineage.LineageVertexProvider;
import org.apache.flink.streaming.api.transformations.SinkTransformation;
import org.apache.flink.streaming.api.transformations.SourceTransformation;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The whole job graph, Kafka source and sink included, built without a broker. */
class JobWiringTest {

    @Test
    void theKafkaSourceAndSinkAttachToTheJobGraph() {
        String plan = wired().getExecutionPlan();

        for (String operator : List.of("test-in", "stay-point-detector", "live-stats", "test-out")) {
            assertTrue(plan.contains(operator), plan);
        }
    }

    @Test
    void theSourceReadsTheSourceTopicAndTheSinkWritesTheSinkTopic() {
        StreamExecutionEnvironment env = wired();

        SinkTransformation<?, ?> sink = first(env.getTransformations(), SinkTransformation.class);
        SourceTransformation<?, ?, ?> source = first(sink.getTransitivePredecessors(), SourceTransformation.class);
        assertEquals(List.of("test-in"), topics(source.getSource()));
        assertEquals(List.of("test-out"), topics(sink.getSink()));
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

    @Test
    void theClusterSetsTheCheckpointInterval() {
        // Managed Flink 2.2 and later fails a job that sets the interval in code.
        assertFalse(wired().getCheckpointConfig().isCheckpointingEnabled());
    }

    /** An environment holding the job, configured to read {@code test-in} and write {@code test-out}. */
    private static StreamExecutionEnvironment wired() {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        StreamIntelligenceJob.wire(env, JobConfig.resolve(
                new String[] {"--source.topic", "test-in", "--sink.topic", "test-out"}, Map.of()));
        return env;
    }

    private static <T> T first(List<Transformation<?>> transformations, Class<T> type) {
        return transformations.stream().filter(type::isInstance).map(type::cast).findFirst().orElseThrow();
    }

    /** The topics a Kafka source or sink reports to Flink's lineage. */
    private static List<String> topics(Object kafkaSourceOrSink) {
        return ((LineageVertexProvider) kafkaSourceOrSink).getLineageVertex().datasets().stream()
                .map(LineageDataset::name)
                .toList();
    }
}
