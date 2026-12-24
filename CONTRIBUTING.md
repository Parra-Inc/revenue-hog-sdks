# Contributing

Thanks for helping. These SDKs ship inside other people's apps, which is
where the rules below come from.

## Ground rules

- **Zero runtime dependencies.** Every SDK in this repo ships with no
  third-party runtime dependencies, and a PR that adds one will be closed.
  Optional integrations (`react-native-iap`, Play Billing) are detected
  lazily and wrapped in try/catch. The one exception is Google's Play
  Integrity library (`com.google.android.play:integrity`) on Android: there
  is no other way to verify an install, so the Kotlin SDK and the React
  Native Android module depend on it. It is still looked up lazily, and an
  app that excludes it runs unverified instead of crashing.
- **Never crash the host app.** All SDK errors are swallowed into the debug
  log. If your change can throw across the public API boundary, it is a bug.
- **Small.** Use the platform's own APIs, and add code only when a feature
  needs it. Every line here ends up in someone else's binary.
- **Tests required.** Cover queue behavior, payload encoding and the retry
  and backoff paths with a mocked transport.

## Workflow

1. Fork, branch from `main`.
2. Make your change in exactly one SDK directory (`swift/`, `react-native/`,
   `kotlin/`) unless it changes the shared contract.
   The code that watches the system for automatic events lives in `swift/` and
   `kotlin/`, and the React Native module ships copies of it. Change the
   originals, then run `scripts/sync-capture.sh`.
3. Run the relevant test suite:
   - `swift test` (repo root; the manifest points into swift/)
   - `cd react-native && npm test && npm run build`
   - `cd kotlin && ./gradlew test`
4. Use conventional commits (`feat(swift): …`, `fix(rn): …`).
5. Open a PR with a short description of the behavior change.

## API contract

The SDKs speak to the endpoints in [docs/api-contract.md](docs/api-contract.md).
Update that file in the same PR as any change to what an SDK sends, and
[docs/automatic-events.md](docs/automatic-events.md) with any change to what it
records by itself.
Contract changes land in the backend first and stay backward compatible,
because SDKs already in shipped apps update slowly.

## Releasing

The three SDKs share one version number. A release bumps it everywhere at
once: `RevenueHog.sdkVersion` in `swift/Sources/RevenueHog/SDKContext.swift`,
`version` in `kotlin/revenuehog-android/build.gradle.kts`, `react-native`'s
`package.json`, `package-lock.json` and `src/version.ts`, and the install
lines in the Swift and Kotlin READMEs. Each SDK sends its version in the
`X-RevenueHog-SDK` header, so run `scripts/check-versions.sh` before tagging;
it fails when any of them disagree.
