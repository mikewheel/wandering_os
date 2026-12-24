package dev.wanderingos.flink;

import org.junit.jupiter.api.Test;
import software.amazon.awssdk.http.SdkHttpService;
import software.amazon.awssdk.http.urlconnection.UrlConnectionSdkHttpService;

import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.ServiceLoader;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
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

    @Test
    void secretArnResolvesConfluentCredsFromSecretsManager() {
        JobConfig cfg = JobConfig.resolve(
                new String[]{"--secret.arn", "arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc"},
                Map.of(),
                arn -> {
                    assertEquals("arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc", arn);
                    return "{\"username\":\"api-key\",\"password\":\"api-secret\"}";
                });
        assertEquals("api-key", cfg.saslUsername);
        assertEquals("api-secret", cfg.saslPassword);
        assertEquals("SASL_SSL", cfg.kafkaClientProps().getProperty("security.protocol"),
                "secret-resolved creds must flip the clients to Confluent auth");
    }

    @Test
    void explicitSaslCredentialsSkipTheSecretFetch() {
        JobConfig cfg = JobConfig.resolve(
                new String[0],
                Map.of(
                        "WOS_KAFKA_SECRET_ARN", "arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc",
                        "WOS_SASL_USERNAME", "explicit-key",
                        "WOS_SASL_PASSWORD", "explicit-secret"),
                arn -> {
                    throw new AssertionError("explicit credentials must win without a Secrets Manager call");
                });
        assertEquals("explicit-key", cfg.saslUsername);
    }

    @Test
    void placeholderSecretFailsFastInsteadOfDyingInKafkaAuth() {
        // bus-stack.ts seeds the secret with this username until `just
        // bootstrap-secrets` runs — starting the job then must be a clear
        // config error, not a cryptic SASL failure 10 minutes in.
        IllegalStateException e = assertThrows(IllegalStateException.class, () -> JobConfig.resolve(
                new String[]{"--secret.arn", "arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc"},
                Map.of(),
                arn -> "{\"username\":\"pending-confluent-api-key\",\"password\":\"x\"}"));
        assertTrue(e.getMessage().contains("bootstrap-secrets"), "error must point at the fix");
    }

    /** The AWS SDK brings a second client with every service, and a new release may name it anew. */
    @Test
    void theJobBundlesOnlyTheHttpClientItUses() {
        List<String> clients = ServiceLoader.load(SdkHttpService.class).stream()
                .map(client -> client.type().getName())
                .toList();
        assertEquals(List.of(UrlConnectionSdkHttpService.class.getName()), clients);
    }

    @Test
    void malformedOrIncompleteSecretFailsFast() {
        assertThrows(IllegalStateException.class, () -> JobConfig.resolve(
                new String[]{"--secret.arn", "arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc"},
                Map.of(),
                arn -> "not-json"));
        assertThrows(IllegalStateException.class, () -> JobConfig.resolve(
                new String[]{"--secret.arn", "arn:aws:secretsmanager:us-east-1:458443189947:secret:wos-abc"},
                Map.of(),
                arn -> "{\"username\":\"key-only\"}"));
    }
}
