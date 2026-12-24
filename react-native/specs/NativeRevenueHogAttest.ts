import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

// Read by React Native's codegen when the host app builds, to generate the
// native interfaces under ios/ and android/. The SDK itself looks the module
// up by name (src/attestation.ts) and never imports this file, so it stays
// out of the bundle where the module is missing (Expo Go).
//
// One spec serves both platforms: each implements its own primitives and
// rejects the other's.
export interface Spec extends TurboModule {
  isSupported(): Promise<boolean>;
  // An iOS simulator build or an Android emulator.
  isSimulator(): Promise<boolean>;
  // iOS: a new App Attest key id.
  generateKey(): Promise<string>;
  // iOS: attests keyId over SHA-256 of the base64url challenge. Resolves the
  // attestation object as standard base64.
  attestKey(keyId: string, challenge: string): Promise<string>;
  // Android: a classic Play Integrity token for nonce.
  requestIntegrityToken(nonce: string, cloudProjectNumber: string): Promise<string>;
  // Both: device and app context for the daily open ping, as string fields
  // (buildNumber, storefront, appLanguage, pushPermission, deviceClass,
  // installSource), each omitted when unknown. See src/context.ts.
  getDeviceContext(): Promise<Object>;
  // Both, synchronous: why this launch looks like a test ("ui-test",
  // "unit-test", "preview", "switched-off", "test-lab", "monkey"), or "" for
  // an ordinary launch. See src/automatedRun.ts.
  automatedRun(): string;
  // The next four watch the system for automatic events. See src/capture.ts.
  // What they see is sent as the device events RevenueHogAutomaticEvent and
  // RevenueHogPermissionStatuses, and on Android RevenueHogAppState.
  //
  // Whether this app and device are ones they are recorded on.
  automaticEventsSupported(): Promise<boolean>;
  // Watches for the events in names, or carries on with other settings.
  // Android: with rh_session among them it also says when the app is left and
  // comes back. statuses is the last RevenueHogPermissionStatuses event, or "".
  startAutomaticEvents(names: string[], methodWrapping: boolean, statuses: string): void;
  stopAutomaticEvents(): void;
  // Android: the app is about to ask for the rating prompt.
  reviewPromptRequested(): void;
}

export default TurboModuleRegistry.get<Spec>('RevenueHogAttest');
