import { afterEach, describe, expect, it } from 'vitest';
import { detectDevice } from '../src/device';
import { installModules } from './modules';

describe('device model', () => {
  let uninstall = (): void => {};
  afterEach(() => uninstall());

  const model = (fakes: Record<string, unknown>): string | undefined => {
    uninstall = installModules(fakes);
    return detectDevice().deviceModel;
  };
  const deviceInfo = { default: { getModel: () => 'iPhone 17' } };
  const missing = new Error('Cannot find module');

  it('comes from expo-device when react-native-device-info is missing', () => {
    expect(
      model({
        'react-native-device-info': missing,
        'expo-device': { modelId: 'iPhone18,3', modelName: 'iPhone 17' },
      })
    ).toBe('iPhone18,3');
  });

  it('is the name on Android, which has no model ID', () => {
    expect(
      model({
        'react-native-device-info': missing,
        'expo-device': { modelId: null, modelName: 'Pixel 9' },
      })
    ).toBe('Pixel 9');
  });

  it('stays what react-native-device-info says when both are installed', () => {
    expect(
      model({ 'react-native-device-info': deviceInfo, 'expo-device': { modelId: 'iPhone18,3' } })
    ).toBe('iPhone 17');
  });

  it('is left out when neither is there, or the native code is missing', () => {
    expect(model({ 'react-native-device-info': missing, 'expo-device': missing })).toBeUndefined();
    uninstall();
    expect(
      model({
        'react-native-device-info': missing,
        'expo-device': { modelId: null, modelName: null },
      })
    ).toBeUndefined();
  });
});
