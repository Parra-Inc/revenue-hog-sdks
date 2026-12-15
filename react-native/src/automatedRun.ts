/**
 * Decides whether this launch is a test and not a person using the app.
 * Tests send nothing by default: no open ping, no events, no attestation.
 * `enableInTests` in `configure()` turns them back on.
 */
import type { AttestModule } from './attestation';

/** Why the SDK stays off for this launch. */
export type AutomatedRun =
  /** `REVENUEHOG_DISABLED` is set in the environment. */
  | 'switched-off'
  /** An Xcode preview is rendering the app. */
  | 'preview'
  /** Jest, Vitest, a hosted XCTest bundle or Robolectric. */
  | 'unit-test'
  /** XCUITest, Detox, Maestro on iOS, Espresso or another instrumentation. */
  | 'ui-test'
  /** Firebase Test Lab, which also runs Google Play's pre-launch report. */
  | 'test-lab'
  /** `adb shell monkey` or a device in test harness mode. */
  | 'monkey';

const NATIVE_REASONS: readonly AutomatedRun[] = [
  'switched-off',
  'preview',
  'unit-test',
  'ui-test',
  'test-lab',
  'monkey',
];

/** What `detectAutomatedRun` looks at, as plain values so tests can build any case. */
export interface AutomatedRunSignals {
  /** The JavaScript process environment (only a test runner has a real one). */
  env: Record<string, string | undefined>;
  /**
   * What the native module found, already weighed against its own opt-in
   * (`REVENUEHOG_ENABLE_IN_TESTS` on iOS, the `revenuehogEnableInTests`
   * runner argument on Android). Undefined in a binary without the check.
   */
  native?: string;
}

function isOn(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes((value ?? '').trim().toLowerCase());
}

/** `undefined` when the SDK should run normally. */
export function detectAutomatedRun(
  signals: AutomatedRunSignals,
  enableInTests: boolean
): AutomatedRun | undefined {
  const { env } = signals;
  const native = NATIVE_REASONS.find((reason) => reason === signals.native);
  if (isOn(env.REVENUEHOG_DISABLED) || native === 'switched-off') return 'switched-off';
  if (native === 'preview') return 'preview';
  if (enableInTests || isOn(env.REVENUEHOG_ENABLE_IN_TESTS)) return undefined;
  if (env.JEST_WORKER_ID !== undefined || env.VITEST !== undefined) return 'unit-test';
  return native;
}

/** Reads the live signals. Never throws: an unreadable signal counts as absent. */
export function readAutomatedRunSignals(module: AttestModule | undefined): AutomatedRunSignals {
  let env: Record<string, string | undefined> = {};
  try {
    const found = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env;
    if (found && typeof found === 'object') env = found;
  } catch {
    // no process object in this runtime
  }
  let native: string | undefined;
  try {
    // Synchronous on purpose: configure() has to know before its first
    // request. Missing in binaries built before 0.10.0, and it throws under
    // the legacy remote debugger; both read as "not a test".
    const answer = module?.automatedRun?.();
    if (typeof answer === 'string') native = answer;
  } catch {
    // unknown
  }
  return { env, native };
}

/** One line for the console, so a developer who wonders why nothing arrives finds the switch. */
export function automatedRunMessage(reason: AutomatedRun): string {
  const how = 'Nothing is sent. Pass enableInTests: true to configure() to turn it on.';
  switch (reason) {
    case 'switched-off':
      return 'Off for this launch: REVENUEHOG_DISABLED is set. Nothing is sent.';
    case 'preview':
      return 'Off for this launch: running in an Xcode preview. Nothing is sent.';
    case 'unit-test':
      return `Off for this launch: running in a unit test. ${how}`;
    case 'ui-test':
      return `Off for this launch: a UI test is driving the app. ${how}`;
    case 'test-lab':
      return `Off for this launch: running in Firebase Test Lab. ${how}`;
    case 'monkey':
      return `Off for this launch: a monkey or a test harness is driving the device. ${how}`;
  }
}
