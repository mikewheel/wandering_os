package dev.wanderingos.flink;

import org.apache.flink.api.dag.Transformation;
import org.apache.flink.runtime.OperatorIDPair;
import org.apache.flink.runtime.jobgraph.JobVertex;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.streaming.api.graph.StreamGraph;
import org.apache.flink.streaming.api.graph.StreamNode;
import org.apache.flink.streaming.api.lineage.LineageDataset;
import org.apache.flink.streaming.api.lineage.LineageVertexProvider;
import org.apache.flink.streaming.api.transformations.SinkTransformation;
import org.apache.flink.streaming.api.transformations.SourceTransformation;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The whole job graph, Kafka source and sink included, built without a broker. */
class JobWiringTest {

    /**
     * The uid of each operator and the operator id Flink derives from it. A snapshot is matched to
     * operators by these ids, and the job starts with AllowNonRestoredState, so a changed id drops
     * that operator's state without an error. Change an entry only with its uid, when the shape of
     * that operator's state changes.
     */
    private static final Map<String, String> OPERATOR_IDS = Map.of(
            "wos-events-source", "018c1727912821a057e0f639cec2d7a1",
            "stay-point-detector-v2", "2e9e1a1d6263c17ec2d06c417d550aa5",
            "live-stats-v2", "a2df4cedaedec5e35102c8c03e98e8e1",
            "wos-derived-sink", "50aabcb5e556f81c9c124bd1ae159192",
            "Sink Committer: wos-derived-sink", "4913b7cb8719c5578f8b32171b78abf6");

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

    @Test
    void everyOperatorKeepsTheIdItsSnapshotStateIsSavedUnder() {
        StreamGraph graph = wired().getStreamGraph();

        Set<String> uids = graph.getStreamNodes().stream()
                .map(StreamNode::getTransformationUID)
                .collect(Collectors.toSet());
        Set<String> operatorIds = new HashSet<>();
        for (JobVertex vertex : graph.getJobGraph().getVertices()) {
            for (OperatorIDPair ids : vertex.getOperatorIDs()) {
                operatorIds.add(ids.getGeneratedOperatorID().toHexString());
            }
        }

        assertEquals(OPERATOR_IDS.keySet(), uids);
        assertEquals(Set.copyOf(OPERATOR_IDS.values()), operatorIds);
    }

    /** The environment {@code main} runs, configured to read {@code test-in} and write {@code test-out}. */
    private static StreamExecutionEnvironment wired() {
        return StreamIntelligenceJob.environment(
                new String[] {"--source.topic", "test-in", "--sink.topic", "test-out"}, Map.of());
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
