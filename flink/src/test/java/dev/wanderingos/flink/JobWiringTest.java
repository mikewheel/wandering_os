package dev.wanderingos.flink;

import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.junit.jupiter.api.Test;

import java.util.Map;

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
}
