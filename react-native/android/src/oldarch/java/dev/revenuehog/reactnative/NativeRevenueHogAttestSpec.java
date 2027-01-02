package dev.revenuehog.reactnative;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReadableArray;

/**
 * Legacy architecture stand-in for the class codegen generates from
 * specs/NativeRevenueHogAttest.ts on the new architecture. Keep the two in
 * step.
 */
public abstract class NativeRevenueHogAttestSpec extends ReactContextBaseJavaModule {
  public NativeRevenueHogAttestSpec(ReactApplicationContext reactContext) {
    super(reactContext);
  }

  public abstract void isSupported(Promise promise);

  public abstract void isSimulator(Promise promise);

  public abstract void generateKey(Promise promise);

  public abstract void attestKey(String keyId, String challenge, Promise promise);

  public abstract void requestIntegrityToken(
      String nonce, String cloudProjectNumber, Promise promise);

  public abstract void getDeviceContext(Promise promise);

  public abstract String automatedRun();

  public abstract void automaticEventsSupported(Promise promise);

  public abstract void startAutomaticEvents(
      ReadableArray names, boolean methodWrapping, String statuses);

  public abstract void stopAutomaticEvents();

  public abstract void reviewPromptRequested();

  public abstract void configured(double at);

  public abstract void setOwnPages(ReadableArray pages);

  public abstract boolean isReload();

  public abstract boolean isBrowser();

  public abstract void isGuestAccount(String userId, Promise promise);

  public abstract void messageKeys(Promise promise);

  public abstract void keepMessageKeys(String text, Promise promise);

  public abstract void newMessageKey(Promise promise);
}
