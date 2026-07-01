# Basic Event Producer (iOS)

A barebones iOS app that captures **timestamped, multi-modal events** on the edge and either
**pushes** them to a single configurable API endpoint or **stores them locally** as a fallback
when no endpoint is reachable/configured.

> Status: draft. Target device: **iPhone 12 Pro on iOS 26.5** (deployment target iOS 26.0),
> built with **Xcode 26**.

## What it captures

| Modality | Workflow |
| --- | --- |
| **Note** | Longer-form text (a not-so-length-constrained tweet). |
| **Location (single)** | One button → one timestamped GPS fix. |
| **Location (stream)** | A switch → repeated fixes on an interval until flipped off. |
| **Photo / Video** | Snapshot or pick from the library, with an optional caption. |
| **Audio** | Record a voice memo and send it all at once (async, bounded). |
| **Bluetooth (BLE)** | Pair a BLE peripheral, capture its notification byte stream. |
| **Sensors** | One-shot snapshot of motion / barometer / battery / etc. |
| **On-device LLM** | Prompt Apple's Foundation Models, push prompt **and** response. |

The two anticipated backend endpoints are **produce** (push, the focus of this draft) and
**consume** (pull — a stubbed "inbox" for the future).

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the data model and transport contract,
and [`docs/WHATS_MISSING.md`](docs/WHATS_MISSING.md) for the sensor/connectivity survey and
honest limits of what iOS actually permits.

## Build & flash

See [`docs/FLASHING.md`](docs/FLASHING.md) for step-by-step instructions to run this on your
own iPhone with a free Apple ID.

## Fallback behaviour

If no **produce** endpoint is configured (or a send fails), the event is persisted to a local
**outbox** and marked `pending`. You can inspect everything captured in the **Outbox** tab and
retry sending with a single button once you have a backend.
