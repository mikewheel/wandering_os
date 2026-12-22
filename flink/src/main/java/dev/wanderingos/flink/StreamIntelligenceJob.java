package dev.wanderingos.flink;

import org.apache.flink.api.common.eventtime.WatermarkStrategy;
import org.apache.flink.api.common.serialization.SerializationSchema;
import org.apache.flink.connector.base.DeliveryGuarantee;
import org.apache.flink.connector.kafka.sink.KafkaRecordSerializationSchema;
import org.apache.flink.connector.kafka.sink.KafkaSink;
import org.apache.flink.connector.kafka.source.KafkaSource;
import org.apache.flink.connector.kafka.source.enumerator.initializer.OffsetsInitializer;
import org.apache.flink.streaming.api.datastream.DataStream;
import org.apache.flink.streaming.api.datastream.KeyedStream;
import org.apache.flink.streaming.api.datastream.SingleOutputStreamOperator;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;

import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * The stream job: two operators over {@code wos.events.v1}, both writing to {@code wos.derived.v1}.
 *
 * <ul>
 *   <li>{@link StayPointDetector} emits {@code stay} envelopes
 *   <li>{@link LiveStatsFunction} emits {@code live_stats.v1} records
 * </ul>
 *
 * <p>Each trip has its own clock in keyed state, see {@link TripTimeline}. Flink's watermark covers
 * the whole job, where a recent trip would make an older one look late, so the source emits none.
 */
public final class StreamIntelligenceJob {

    private StreamIntelligenceJob() {}

    /** Runs the job {@link #environment} builds. */
    public static void main(String[] args) throws Exception {
        environment(args, System.getenv()).execute("wos-stream-intelligence");
    }

    /**
     * The environment {@link #main} runs, built here so that a test can check it. The cluster sets
     * the checkpoint interval: on Flink 2.2 and later, Managed Flink fails a job that sets it in code.
     */
    static StreamExecutionEnvironment environment(String[] args, Map<String, String> envVars) {
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        wire(env, JobConfig.resolve(args, envVars));
        return env;
    }

    /**
     * Builds the job graph: the Kafka source, both operators and the Kafka sink. The source and sink
     * are named after their topics. Nothing connects to Kafka until the job runs.
     */
    static void wire(StreamExecutionEnvironment env, JobConfig cfg) {
        KafkaSource<EventRecord> source = KafkaSource.<EventRecord>builder()
                .setBootstrapServers(cfg.bootstrapServers)
                .setTopics(cfg.sourceTopic)
                .setGroupId(cfg.groupId)
                .setStartingOffsets(OffsetsInitializer.committedOffsets(OffsetResetStrategy.EARLIEST))
                .setDeserializer(new EnvelopeDeserializationSchema())
                .setProperties(cfg.kafkaClientProps())
                .build();

        DataStream<EventRecord> events = env
                .fromSource(source, WatermarkStrategy.noWatermarks(), cfg.sourceTopic)
                .uid("wos-events-source");

        DataStream<DerivedRecord> derived = buildPipeline(events);

        KafkaSink<DerivedRecord> sink = KafkaSink.<DerivedRecord>builder()
                .setBootstrapServers(cfg.bootstrapServers)
                .setRecordSerializer(recordSerializer(cfg.sinkTopic))
                // Stay ids are repeatable and consumers accept repeats, so transactions add nothing.
                .setDeliveryGuarantee(DeliveryGuarantee.AT_LEAST_ONCE)
                .setKafkaProducerConfig(cfg.kafkaProducerProps())
                .build();

        derived.sinkTo(sink).name(cfg.sinkTopic).uid("wos-derived-sink");
    }

    /**
     * How the sink writes a record to {@code topic}: the trip as key, so each trip's records stay in
     * order on one partition, and the JSON as value, both in UTF-8.
     */
    static KafkaRecordSerializationSchema<DerivedRecord> recordSerializer(String topic) {
        return KafkaRecordSerializationSchema.<DerivedRecord>builder()
                .setTopic(topic)
                .setKeySerializationSchema(new KeySchema())
                .setValueSerializationSchema(new ValueSchema())
                .build();
    }

    /**
     * The Kafka key of a record. A named class, because the Kafka sink on Flink 2.x reads the record
     * type of its serializers by reflection, and a lambda does not carry it.
     */
    static final class KeySchema implements SerializationSchema<DerivedRecord> {
        private static final long serialVersionUID = 1L;

        @Override
        public byte[] serialize(DerivedRecord record) {
            return record.key.getBytes(StandardCharsets.UTF_8);
        }
    }

    /** The Kafka value of a record. A named class for the same reason as {@link KeySchema}. */
    static final class ValueSchema implements SerializationSchema<DerivedRecord> {
        private static final long serialVersionUID = 1L;

        @Override
        public byte[] serialize(DerivedRecord record) {
            return record.json.getBytes(StandardCharsets.UTF_8);
        }
    }

    /**
     * Both operators, without the Kafka source and sink, so that tests can supply the events.
     *
     * <p>The operators rely on Kafka's order within a trip. Keep the stream keyed straight from the
     * source, because a step in between with another parallelism would shuffle the events.
     *
     * <p>A {@code uid} ties an operator to its state in a snapshot. Change the uid whenever the
     * shape of that state changes.
     */
    public static DataStream<DerivedRecord> buildPipeline(DataStream<EventRecord> events) {
        KeyedStream<EventRecord, String> byTrip = events.keyBy(EventRecord::stateKey);

        SingleOutputStreamOperator<DerivedRecord> stays = byTrip
                .process(new StayPointDetector())
                .name("stay-point-detector")
                .uid("stay-point-detector-v2");

        SingleOutputStreamOperator<DerivedRecord> stats = byTrip
                .process(new LiveStatsFunction())
                .name("live-stats")
                .uid("live-stats-v2");

        return stays.union(stats);
    }
}
