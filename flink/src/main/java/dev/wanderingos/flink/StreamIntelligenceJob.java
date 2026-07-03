package dev.wanderingos.flink;

import org.apache.flink.api.common.eventtime.SerializableTimestampAssigner;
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
import org.apache.flink.streaming.api.windowing.assigners.TumblingEventTimeWindows;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;

import java.nio.charset.StandardCharsets;
import java.time.Duration;

/**
 * wos-stream-intelligence (PRD §11): one job, two keyed operators over
 * {@code wos.events.v1}, both writing to {@code wos.derived.v1}.
 *
 * <ul>
 *   <li>{@link StayPointDetector} — canonical §3.2 {@code stay} envelopes</li>
 *   <li>{@link LiveStatsFunction} — {@code live_stats.v1} JSON records</li>
 * </ul>
 *
 * <p>Event time comes from {@code createdAt} with 5 min bounded
 * out-of-orderness (teaching note #4 — the app uploads in batches, so late
 * data is a daily reality). Every stateful operator carries a stable
 * {@code uid} so savepoint→restore keeps working across job changes
 * (teaching note #5).
 */
public final class StreamIntelligenceJob {

    public static final Duration OUT_OF_ORDERNESS = Duration.ofMinutes(5);

    private StreamIntelligenceJob() {}

    public static void main(String[] args) throws Exception {
        JobConfig cfg = JobConfig.resolve(args, System.getenv());
        StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
        // Local/dev checkpointing; on MSF the service-managed checkpoint config wins.
        env.enableCheckpointing(60_000L);

        KafkaSource<EventRecord> source = KafkaSource.<EventRecord>builder()
                .setBootstrapServers(cfg.bootstrapServers)
                .setTopics(cfg.sourceTopic)
                .setGroupId(cfg.groupId)
                .setStartingOffsets(OffsetsInitializer.committedOffsets(OffsetResetStrategy.EARLIEST))
                .setValueOnlyDeserializer(new EnvelopeDeserializationSchema())
                .setProperties(cfg.kafkaClientProps())
                .build();

        DataStream<EventRecord> events = env
                .fromSource(source, watermarks(), "wos.events.v1")
                .uid("wos-events-source");

        DataStream<DerivedRecord> derived = buildPipeline(events);

        KafkaSink<DerivedRecord> sink = KafkaSink.<DerivedRecord>builder()
                .setBootstrapServers(cfg.bootstrapServers)
                .setRecordSerializer(KafkaRecordSerializationSchema.<DerivedRecord>builder()
                        .setTopic(cfg.sinkTopic)
                        // wos.derived.v1 is keyed by tripId (PRD §5.3).
                        .setKeySerializationSchema(
                                (SerializationSchema<DerivedRecord>) r -> r.key.getBytes(StandardCharsets.UTF_8))
                        .setValueSerializationSchema(
                                (SerializationSchema<DerivedRecord>) r -> r.json.getBytes(StandardCharsets.UTF_8))
                        .build())
                // At-least-once + deterministic stay ids + idempotent consumers ≫
                // Kafka transactions at this volume.
                .setDeliveryGuarantee(DeliveryGuarantee.AT_LEAST_ONCE)
                .setKafkaProducerConfig(cfg.kafkaProducerProps())
                .build();

        derived.sinkTo(sink).name("wos.derived.v1").uid("wos-derived-sink");

        env.execute("wos-stream-intelligence");
    }

    /** Event time from createdAt; ~5 min bounded out-of-orderness; idle partitions released after 1 min. */
    public static WatermarkStrategy<EventRecord> watermarks() {
        return WatermarkStrategy
                .<EventRecord>forBoundedOutOfOrderness(OUT_OF_ORDERNESS)
                .withTimestampAssigner((SerializableTimestampAssigner<EventRecord>) (event, ts) -> event.ts)
                .withIdleness(Duration.ofMinutes(1));
    }

    /**
     * The two keyed operators (keyBy = trip key). Package-visible seam for the
     * MiniCluster tests, which feed bounded sources instead of Kafka.
     *
     * <p>Teaching note (keyBy = partition parallelism): the source can use at
     * most 6 subtasks (wos.events.v1 has 6 partitions); after keyBy the
     * per-<em>key</em> ordering guarantee is what the stay detector leans on —
     * all events of one trip flow through one subtask in arrival order,
     * whatever the operator parallelism.
     */
    public static DataStream<DerivedRecord> buildPipeline(DataStream<EventRecord> events) {
        KeyedStream<EventRecord, String> byKey = events.keyBy(e -> e.key);

        SingleOutputStreamOperator<DerivedRecord> stays = byKey
                .process(new StayPointDetector())
                .name("stay-point-detector")
                .uid("stay-point-detector");

        SingleOutputStreamOperator<DerivedRecord> stats = byKey
                .window(TumblingEventTimeWindows.of(Duration.ofMillis(LiveStatsFunction.WINDOW_SIZE_MS)))
                .process(new LiveStatsFunction())
                .name("live-stats")
                .uid("live-stats");

        return stays.union(stats);
    }
}
