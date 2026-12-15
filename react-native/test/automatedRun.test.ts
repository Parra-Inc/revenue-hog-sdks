import { afterEach, describe, expect, it, vi } from 'vitest';
import RevenueHog from '../src/index';
import {
  automatedRunMessage,
  detectAutomatedRun,
  readAutomatedRunSignals,
  type AutomatedRun,
} from '../src/automatedRun';
import type { AttestModule } from '../src/attestation';
import { memoryStorage } from '../src/storage';
import { mockFetch } from './helpers';

const REASONS: AutomatedRun[] = ['switched-off', 'preview', 'unit-test', 'ui-test', 'test-lab', 'monkey'];

describe('detectAutomatedRun', () => {
  it('lets an ordinary launch run', () => {
    expect(detectAutomatedRun({ env: {} }, false)).toBeUndefined();
    expect(detectAutomatedRun({ env: {}, native: '' }, false)).toBeUndefined();
    expect(detectAutomatedRun({ env: { NODE_ENV: 'production' }, native: '' }, false)).toBeUndefined();
  });

  it('is off under Jest and Vitest', () => {
    expect(detectAutomatedRun({ env: { JEST_WORKER_ID: '1' } }, false)).toBe('unit-test');
    expect(detectAutomatedRun({ env: { VITEST: 'true' } }, false)).toBe('unit-test');
  });

  it('passes on what the native module found', () => {
    for (const reason of REASONS) {
      expect(detectAutomatedRun({ env: {}, native: reason }, false)).toBe(reason);
    }
  });

  it('ignores an answer it does not know', () => {
    expect(detectAutomatedRun({ env: {}, native: 'something-new' }, false)).toBeUndefined();
  });

  it('enableInTests turns tests back on', () => {
    expect(detectAutomatedRun({ env: { JEST_WORKER_ID: '1' }, native: 'ui-test' }, true)).toBeUndefined();
    expect(detectAutomatedRun({ env: {}, native: 'test-lab' }, true)).toBeUndefined();
    expect(
      detectAutomatedRun({ env: { VITEST: 'true', REVENUEHOG_ENABLE_IN_TESTS: '1' } }, false)
    ).toBeUndefined();
  });

  it('keeps previews and the off switch off even with enableInTests', () => {
    expect(detectAutomatedRun({ env: {}, native: 'preview' }, true)).toBe('preview');
    expect(detectAutomatedRun({ env: {}, native: 'switched-off' }, true)).toBe('switched-off');
    for (const value of ['1', 'true', 'YES', ' 1 ']) {
      expect(detectAutomatedRun({ env: { REVENUEHOG_DISABLED: value } }, true)).toBe('switched-off');
    }
    for (const value of ['0', 'false', '', 'no']) {
      expect(detectAutomatedRun({ env: { REVENUEHOG_DISABLED: value } }, false)).toBeUndefined();
    }
  });
});

describe('readAutomatedRunSignals', () => {
  const moduleWith = (automatedRun: unknown) => ({ automatedRun }) as unknown as AttestModule;

  it('sees this Vitest run', () => {
    expect(detectAutomatedRun(readAutomatedRunSignals(undefined), false)).toBe('unit-test');
  });

  it('reads the native answer synchronously', () => {
    expect(readAutomatedRunSignals(moduleWith(() => 'ui-test')).native).toBe('ui-test');
    expect(readAutomatedRunSignals(moduleWith(() => '')).native).toBe('');
  });

  it('treats a missing, throwing or non-string native check as unknown', () => {
    expect(readAutomatedRunSignals(undefined).native).toBeUndefined();
    expect(readAutomatedRunSignals(moduleWith(undefined)).native).toBeUndefined();
    expect(
      readAutomatedRunSignals(
        moduleWith(() => {
          throw new Error('sync methods are unavailable under the remote debugger');
        })
      ).native
    ).toBeUndefined();
    expect(readAutomatedRunSignals(moduleWith(() => Promise.resolve('ui-test'))).native).toBeUndefined();
  });
});

describe('automatedRunMessage', () => {
  it('explains every reason and names the switch', () => {
    for (const reason of REASONS) {
      const message = automatedRunMessage(reason);
      expect(message.startsWith('Off for this launch: ')).toBe(true);
      expect(message).toContain('Nothing is sent.');
      expect(message).not.toContain('—');
    }
    expect(automatedRunMessage('ui-test')).toContain('enableInTests: true');
    expect(automatedRunMessage('unit-test')).toContain('enableInTests: true');
  });
});

describe('configure in a test', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stays off by default: no request, quiet no-ops, fallback paywall', async () => {
    const transport = mockFetch();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    RevenueHog.configure({
      baseUrl: 'https://example.test',
      bundleId: 'com.example.app',
      storage: memoryStorage(),
      fetch: transport.fetch,
    });

    await RevenueHog.identify('user_1');
    await RevenueHog.track('onboarding_step', { step: 'welcome', index: 0 });
    await RevenueHog.setAttributes({ plan: 'pro' });
    await RevenueHog.setUserProperties({ cook_frequency: 'daily' });
    await RevenueHog.attributePurchase({ originalTransactionId: 't' });
    await RevenueHog.sendAdServicesToken('token');
    await RevenueHog.reset();
    await RevenueHog.flush();

    const paywall = await RevenueHog.paywall('pro', ['pro.monthly', 'pro.yearly']);
    expect(paywall.productIds).toEqual(['pro.monthly', 'pro.yearly']);
    expect(paywall.isFallback).toBe(true);
    await RevenueHog.paywallShown(paywall, ['pro.monthly']);

    expect(await RevenueHog.sendFeedback({ kind: 'bug', message: 'It broke.' })).toEqual({
      status: 'rejected',
      reason: 'off for this launch',
    });
    expect(await RevenueHog.presentChurnSurvey()).toEqual({ type: 'notShown' });

    // Let anything that was (wrongly) started reach the transport.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.requests).toEqual([]);

    // One line says why, and nothing warns about a missing configure().
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual([
      '[revenuehog] Off for this launch: running in a unit test. Nothing is sent. Pass enableInTests: true to configure() to turn it on.',
    ]);
  });

  it('still hands out the install id, without a request', async () => {
    const transport = mockFetch();
    const storage = memoryStorage();
    RevenueHog.configure({
      baseUrl: 'https://example.test',
      bundleId: 'com.example.app',
      storage,
      logLevel: 'silent',
      fetch: transport.fetch,
    });
    const id = await RevenueHog.getInstallId();
    expect(id).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
    expect(await storage.getItem('rh_install_id')).toBe(id);
    expect(transport.requests).toEqual([]);
  });

  it('runs when enableInTests is set, and goes quiet again on a plain configure', async () => {
    const transport = mockFetch();
    const config = {
      baseUrl: 'https://example.test',
      bundleId: 'com.example.app',
      storage: memoryStorage(),
      logLevel: 'silent' as const,
      fetch: transport.fetch,
      autoAttribution: false,
    };
    RevenueHog.configure({ ...config, enableInTests: true });
    await RevenueHog.identify('user_1');
    expect(transport.requests.map((r) => r.url)).toContain(
      'https://example.test/api/sdk/v1/identify'
    );

    RevenueHog.configure(config);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = transport.requests.length;
    await RevenueHog.identify('user_2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.requests.length).toBe(before);
  });
});
