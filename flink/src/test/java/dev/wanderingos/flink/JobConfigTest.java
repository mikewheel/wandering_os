package dev.wanderingos.flink;

import org.junit.jupiter.api.Test;

import java.util.Map;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class JobConfigTest {

    @Test
    void defaultsTargetTheDevComposeOverPlaintext() {
        JobConfig cfg = JobConfig.resolve(new String[0], Map.of());
        assertEquals("localhost:19092", cfg.bootstrapServers);
        assertEquals("wos.events.v1", cfg.sourceTopic);
        assertEquals("wos.derived.v1", cfg.sinkTopic);
        assertEquals("wos-flink", cfg.groupId);
        assertNull(cfg.saslUsername);
        assertTrue(cfg.kafkaClientProps().isEmpty(), "no credentials -> PLAINTEXT, no SASL config");
    }

    @Test
    void argsOverrideEnvironmentWhichOverridesDefaults() {
        Map<String, String> env = Map.of(
                "WOS_BOOTSTRAP_SERVERS", "env-broker:9092",
                "WOS_GROUP_ID", "env-group");
        JobConfig cfg = JobConfig.resolve(
                new String[]{"--bootstrap.servers", "arg-broker:9092"}, env);
        assertEquals("arg-broker:9092", cfg.bootstrapServers, "CLI args win");
        assertEquals("env-group", cfg.groupId, "env beats defaults");
        assertEquals("wos.derived.v1", cfg.sinkTopic, "defaults fill the rest");
    }

    @Test
    void saslCredentialsSwitchClientsToConfluentBasicAuth() {
        JobConfig cfg = JobConfig.resolve(new String[0], Map.of(
                "WOS_SASL_USERNAME", "api-key",
                "WOS_SASL_PASSWORD", "api\"secret"));
        Properties p = cfg.kafkaClientProps();
        assertEquals("SASL_SSL", p.getProperty("security.protocol"));
        assertEquals("PLAIN", p.getProperty("sasl.mechanism"));
        assertTrue(p.getProperty("sasl.jaas.config").contains("username=\"api-key\""));
        assertTrue(p.getProperty("sasl.jaas.config").contains("password=\"api\\\"secret\""),
                "quotes in secrets must be JAAS-escaped");

        Properties producer = cfg.kafkaProducerProps();
        assertEquals("all", producer.getProperty("acks"), "PRD §5.3 teaching note #2");
        assertEquals("true", producer.getProperty("enable.idempotence"));
    }
}
