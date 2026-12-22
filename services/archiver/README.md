# Archiver

One Lambda function that copies every event from Kafka to S3. The archive bucket is the permanent record: the graph and the published pages can be rebuilt from it with `just replay`.

![The bus stack: credentials, archive path and failure path](../../docs/diagrams/stack-bus.svg)

## Entry point

`handler` in [src/handler.ts](src/handler.ts), the only source file.

| | |
|---|---|
| Trigger | Kafka topic `wos.events.v1`, consumer group `wos-archiver`, batches of up to 100 |
| Writes | `events/<yyyy>/<mm>/<dd>/<eventId>/event.json` in the archive bucket |
| Writes | `archivedAt` and `s3EventKey` on the event's ledger row |
| On failure | Batch metadata to the SQS queue `wos-events-dlt` |

For each batch the handler parses every record, then writes each envelope to S3 and stamps its ledger row. Parsing first means a malformed record fails the batch before anything is written.

It logs a `batch` line with every event id before it starts, an `archived` line per record, and `record failed` with the record's event id and offset before it rethrows. [OBSERVABILITY.md](../../docs/OBSERVABILITY.md#following-one-event) lists the fields.

## Design

- The date in the key comes from the device's `createdAt`, so an event captured offline on June 3 and uploaded on June 5 is filed under June 3.
- The key depends only on the envelope. Duplicate deliveries and replays overwrite the same object.
- The object body is the envelope as it arrived. Attachments live in the assets bucket, and the envelope points to them with `meta.s3Key`.
- The ledger update touches only the archiver's two fields and requires the row to exist. If the row has been deleted, the stamp is dropped and logged.

To check whether an event reached S3, read its ledger row (`pk = EV#<eventId>`, `sk = META`).

## Dead letters

`wos-events-dlt` receives batches that keep failing from every Kafka consumer. Each message holds the topic, partition and offset range. Read the record itself from the Kafka topic at that offset. Messages are kept for 14 days, and `DltDepthAlarm` fires on the first one.

## Configuration

| Variable | Meaning |
|---|---|
| `WOS_ARCHIVE_BUCKET` | Archive bucket |
| `WOS_LEDGER_TABLE` | Ledger table |

Both are set in [infra/lib/bus-stack.ts](../../infra/lib/bus-stack.ts), which also defines the dead-letter queue.

## Tests

```bash
npm test --workspace services/archiver
```

The S3 and DynamoDB clients are mocked.

## Next

[tools/src/replay.ts](../../tools/src/replay.ts) reads the archive back and re-produces it to Kafka.
