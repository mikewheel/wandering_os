package dev.wanderingos.flink;

import com.amazonaws.services.kinesisanalytics.runtime.KinesisAnalyticsRuntime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;

import java.io.Serializable;
import java.util.HashMap;
import java.util.Map;
import java.util.Properties;
import java.util.function.Function;

/**
 * Job configuration — parameterized, no secrets in code.
 *
 * <p>Precedence (lowest to highest): defaults &lt; MSF runtime properties
 * (property group {@code wos.flink}) &lt; environment ({@code WOS_*}) &lt; CLI
 * args ({@code --bootstrap.servers …}). With SASL credentials present the
 * clients speak SASL_SSL/PLAIN (Confluent Cloud BASIC auth); without them,
 * PLAINTEXT (local redpanda in flink/dev).
 *
 * <p>On MSF the credentials are not in the property map at all: the group
 * carries {@code secret.arn} (the WosBusStack Confluent secret) and the job
 * fetches {@code {username,password}} from Secrets Manager at startup under
 * its execution role — the same runtime-resolution pattern the λ services use
 * ({@code services/shared/src/secrets.ts}), so rotation is just a secret
 * write. Explicit {@code sasl.*} values (env/args) win and skip the fetch.
 */
public final class JobConfig implements Serializable {

    private static final long serialVersionUID = 1L;

    /** The dev compose redpanda external listener. */
    public static final String DEFAULT_BOOTSTRAP_SERVERS = "localhost:19092";
    public static final String DEFAULT_SOURCE_TOPIC = "wos.events.v1";
    public static final String DEFAULT_SINK_TOPIC = "wos.derived.v1";
    public static final String DEFAULT_GROUP_ID = "wos-flink";

    /** MSF console/CDK property group read at startup. */
    public static final String MSF_PROPERTY_GROUP = "wos.flink";

    /** What bus-stack.ts seeds the Confluent secret with until `just bootstrap-secrets` runs. */
    static final String SECRET_PLACEHOLDER_USERNAME = "pending-confluent-api-key";

    private static final ObjectMapper MAPPER = new ObjectMapper();

    public final String bootstrapServers;
    public final String sourceTopic;
    public final String sinkTopic;
    public final String groupId;
    public final String saslUsername;
    public final String saslPassword;

    private JobConfig(Map<String, String> cfg) {
        this.bootstrapServers = cfg.get("bootstrap.servers");
        this.sourceTopic = cfg.get("source.topic");
        this.sinkTopic = cfg.get("sink.topic");
        this.groupId = cfg.get("group.id");
        this.saslUsername = cfg.get("sasl.username");
        this.saslPassword = cfg.get("sasl.password");
    }

    public static JobConfig resolve(String[] args, Map<String, String> env) {
        return resolve(args, env, JobConfig::fetchSecretString);
    }

    /** Seam for tests: {@code secretFetcher} maps a secret ARN to its SecretString. */
    static JobConfig resolve(String[] args, Map<String, String> env,
                             Function<String, String> secretFetcher) {
        Map<String, String> cfg = new HashMap<>();
        cfg.put("bootstrap.servers", DEFAULT_BOOTSTRAP_SERVERS);
        cfg.put("source.topic", DEFAULT_SOURCE_TOPIC);
        cfg.put("sink.topic", DEFAULT_SINK_TOPIC);
        cfg.put("group.id", DEFAULT_GROUP_ID);

        // MSF runtime properties; throws/returns nothing useful outside MSF.
        try {
            Map<String, Properties> runtime = KinesisAnalyticsRuntime.getApplicationProperties();
            Properties group = runtime == null ? null : runtime.get(MSF_PROPERTY_GROUP);
            if (group != null) {
                for (String name : group.stringPropertyNames()) {
                    cfg.put(name, group.getProperty(name));
                }
            }
        } catch (Exception ignored) {
            // not running on MSF
        }

        putIfSet(cfg, "bootstrap.servers", env.get("WOS_BOOTSTRAP_SERVERS"));
        putIfSet(cfg, "source.topic", env.get("WOS_SOURCE_TOPIC"));
        putIfSet(cfg, "sink.topic", env.get("WOS_SINK_TOPIC"));
        putIfSet(cfg, "group.id", env.get("WOS_GROUP_ID"));
        putIfSet(cfg, "sasl.username", env.get("WOS_SASL_USERNAME"));
        putIfSet(cfg, "sasl.password", env.get("WOS_SASL_PASSWORD"));
        putIfSet(cfg, "secret.arn", env.get("WOS_KAFKA_SECRET_ARN"));

        for (int i = 0; i + 1 < args.length; i += 2) {
            if (args[i].startsWith("--")) {
                cfg.put(args[i].substring(2), args[i + 1]);
            }
        }

        String secretArn = cfg.get("secret.arn");
        boolean noExplicitCreds = cfg.get("sasl.username") == null || cfg.get("sasl.username").isEmpty();
        if (noExplicitCreds && secretArn != null && !secretArn.isEmpty()) {
            applyConfluentSecret(cfg, secretArn, secretFetcher.apply(secretArn));
        }
        return new JobConfig(cfg);
    }

    private static void applyConfluentSecret(Map<String, String> cfg, String arn, String secretString) {
        JsonNode secret;
        try {
            secret = MAPPER.readTree(secretString);
        } catch (Exception e) {
            throw new IllegalStateException(
                    "Confluent secret " + arn + " is not JSON — expected {\"username\",\"password\"}", e);
        }
        String username = secret.path("username").asText("");
        String password = secret.path("password").asText("");
        if (username.isEmpty() || password.isEmpty()) {
            throw new IllegalStateException(
                    "Confluent secret " + arn + " must contain non-empty username and password keys");
        }
        if (SECRET_PLACEHOLDER_USERNAME.equals(username)) {
            throw new IllegalStateException(
                    "Confluent secret " + arn + " still holds the deploy-time placeholder — "
                            + "run `just bootstrap-secrets` with the real API key/secret before starting the job");
        }
        cfg.put("sasl.username", username);
        cfg.put("sasl.password", password);
    }

    /** Live fetch, used outside tests. Region comes from the ARN itself. */
    private static String fetchSecretString(String arn) {
        String[] parts = arn.split(":");
        if (parts.length < 5 || !"arn".equals(parts[0])) {
            throw new IllegalStateException("secret.arn is not a Secrets Manager ARN: " + arn);
        }
        try (SecretsManagerClient sm = SecretsManagerClient.builder()
                .region(Region.of(parts[3]))
                .httpClientBuilder(UrlConnectionHttpClient.builder())
                .build()) {
            return sm.getSecretValue(r -> r.secretId(arn)).secretString();
        }
    }

    /** Shared client security config: SASL_SSL/PLAIN when credentials are set, else PLAINTEXT. */
    public Properties kafkaClientProps() {
        Properties p = new Properties();
        if (saslUsername != null && !saslUsername.isEmpty() && saslPassword != null) {
            p.setProperty("security.protocol", "SASL_SSL");
            p.setProperty("sasl.mechanism", "PLAIN");
            p.setProperty("sasl.jaas.config",
                    "org.apache.kafka.common.security.plain.PlainLoginModule required"
                            + " username=\"" + jaasEscape(saslUsername) + "\""
                            + " password=\"" + jaasEscape(saslPassword) + "\";");
            p.setProperty("client.dns.lookup", "use_all_dns_ips");
        }
        return p;
    }

    /** Producer config per PRD §5.3 teaching note #2: idempotent, acks=all. */
    public Properties kafkaProducerProps() {
        Properties p = kafkaClientProps();
        p.setProperty("acks", "all");
        p.setProperty("enable.idempotence", "true");
        return p;
    }

    private static void putIfSet(Map<String, String> cfg, String key, String value) {
        if (value != null && !value.isEmpty()) {
            cfg.put(key, value);
        }
    }

    private static String jaasEscape(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}
