# Apple Foundation Models — third-party providers (and why Claude is parked)

## What it is

iOS 26 shipped the **Foundation Models framework** with a single on-device model
(`SystemLanguageModel`). At WWDC 2026, iOS 27 opened it up: the same
`LanguageModelSession` API can drive *any* model that conforms to two public
protocols —

- **`LanguageModel`** — declares a model's capabilities and hands the session its
  configuration.
- **`LanguageModelExecutor`** — where generation actually happens.

So one app-side API — `LanguageModelSession(model:).respond(to:)`, plus streaming,
`@Generable` guided output, and tool calling — works across:

- **On-device** — `SystemLanguageModel` (private, offline, lightweight). iOS 26+.
- **Apple cloud** — `PrivateCloudComputeLanguageModel` (a larger Apple model over
  Private Cloud Compute). iOS 27+.
- **Third-party** — anyone can ship a package that conforms a provider to
  `LanguageModel`. Anthropic did:
  [`ClaudeForFoundationModels`][pkg] exposes `ClaudeLanguageModel`, so you drive
  Claude with the exact same session API (`ClaudeLanguageModel(name: .opus4_8,
  auth: .apiKey(...))` → `LanguageModelSession(model:)`).

## Why it's cool

Model choice becomes a **one-line swap of the `model:` argument** — the prompt, the
guided-generation types, the tool definitions, and the UI stay identical whether
you're running the on-device model, Apple's cloud, or Claude. For this app that's a
natural fit: the LLM capture screen builds a single `LanguageModelSession`, and the
picker just changes which model backs it. We had all three wired behind one
`LLMBackend` protocol (`OnDeviceBackend`, `AppleCloudBackend`, `ClaudeBackend`).

## Why Claude is parked (for now)

`ClaudeForFoundationModels` 0.1.2 (the latest tag) **does not compile against the
current iOS 27.0 developer beta seed.** Its `RequestBuilder` pattern-matches
`SamplingMode.kind`'s `.top` / `.nucleus` cases with a two-value arity
(`case .top(let k, _)`), but Apple dropped the sampling-seed value in this seed, so
the pattern no longer matches (`'_' can only appear in a pattern`). It's an upstream
"beta APIs changed" breakage, not ours — filed upstream as
[anthropics/ClaudeForFoundationModels#10][issue].

Crucially, **we don't need Claude in the app**: notes tagged `@bot` already route
through the backend, which calls the Anthropic API server-side. So we removed the
Claude provider and its SwiftPM dependency, and kept the picker to **on-device +
Apple cloud**. The `LLMBackend` seam stays, so a Claude backend can slot back in as
a small, self-contained change.

## The `#if compiler(>=6.4)` gate

Apple cloud (`PrivateCloudComputeLanguageModel`) only exists in the iOS 27 SDK, so
`AppleCloudBackend` is wrapped in `#if compiler(>=6.4)` in `LLMBackends.swift`.
Stable Xcode 26 ships Swift 6.3 and CI builds there — it skips the block and the app
is on-device-only. Xcode 27 ships Swift 6.4 and compiles Apple cloud in. No build
flag to manage; it self-resolves once a toolchain (and eventually GitHub's runners)
moves to Xcode 27.

## Revisit when

Watch [`ClaudeForFoundationModels`][pkg] for a release **> 0.1.2** (ideally its first
major, once the beta APIs settle). To bring it back: re-add the SwiftPM dependency,
add a `ClaudeBackend` behind `LLMBackend`, add a `.claude` `ModelChoice` case and an
API-key setting, and it slots straight in. The API-key path is dev-only when bundled
— move to `.proxied` (backend adds the credential) before any release.

[pkg]: https://github.com/anthropics/ClaudeForFoundationModels
[issue]: https://github.com/anthropics/ClaudeForFoundationModels/issues/10
