# OS compatibility

The oldest systems each SDK runs on, and why. If you change a minimum, change this page in the same commit.

| SDK | Platform | Minimum | Verdict |
|---|---|---|---|
| Swift | Swift SDK | iOS 15, macOS 12, tvOS 15, watchOS 8 | **Hard limit** |
| Android | Android SDK | Android 7 (API 24) | **Standard** |
| React Native | React Native SDK | the app's own React Native minimum, or iOS 13.4 and API 23 if none is set | **Standard** |

## Swift

| Platform | Minimum | Set in | Verdict |
|---|---|---|---|
| Swift SDK | iOS 15, macOS 12, tvOS 15, watchOS 8 | `Package.swift` | **Hard limit** |

### Swift SDK: iOS 15, macOS 12, tvOS 15, watchOS 8

**Why this minimum:** the SDK is built on StoreKit 2, which starts at exactly these versions.

**Why not lower:** purchases would have to be rewritten on the older StoreKit.

**Raise it with care:** this minimum is passed on to every app that uses the SDK. An app cannot support a phone that the SDK does not.

## Android

| Platform | Minimum | Set in | Verdict |
|---|---|---|---|
| Android SDK | Android 7 (API 24) | `kotlin/revenuehog-android/build.gradle.kts` | **Standard** |

### Android SDK: Android 7 (API 24)

**Why this minimum:** it matches React Native's own minimum, so the SDK never holds back an app that uses it.

**Could it go lower?** There is no need.

## React Native

| Platform | Minimum | Set in | Verdict |
|---|---|---|---|
| React Native SDK | the app's own React Native minimum, or iOS 13.4 and API 23 if none is set | `react-native/RevenueHogReactNative.podspec`, `react-native/android/build.gradle` | **Standard** |

### React Native SDK

**Why this minimum:** it follows whatever the app's version of React Native asks for, so it adds no limit of its own. Today that is iOS 15.1 and Android 7.

**Keep an eye on:** the fallback values (iOS 13.4, API 23) are lower than the Swift and Android SDKs support. They only apply when the app sets nothing.

## What the verdicts mean

- **Hard limit:** going lower means a rebuild, such as a new database, or the framework does not allow it.
- **Not worth lowering:** possible, but it means a rewrite that would reach very few extra people.
- **Core feature:** something the app is built around needs this version.
- **Standard:** our normal minimum. Going lower is possible, and the work is listed.
- **No good reason:** nothing found that needs a version this new. Lower it, or write the reason here.

"A newer API is nicer to write" is not a reason. Put the newer API behind an availability check instead.

Checked 2026-12-30 by reading the code. The app was not built or run on the older systems. Device shares are worldwide figures from the same day.
