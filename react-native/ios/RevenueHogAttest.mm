#import "RevenueHogAttest.h"

// Built as a framework (use_frameworks!) the Swift header lives under the
// module name; built as a static library it sits next to the sources.
#if __has_include(<RevenueHogReactNative/RevenueHogReactNative-Swift.h>)
#import <RevenueHogReactNative/RevenueHogReactNative-Swift.h>
#else
#import "RevenueHogReactNative-Swift.h"
#endif

// Primitives only: the enrollment protocol lives in TypeScript
// (src/attestation.ts), where it is tested without a device.
@implementation RevenueHogAttest

RCT_EXPORT_MODULE()

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

RCT_EXPORT_METHOD(isSupported:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  resolve(@([RevenueHogAttestImpl isSupported]));
}

RCT_EXPORT_METHOD(isSimulator:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  resolve(@([RevenueHogAttestImpl isSimulator]));
}

RCT_EXPORT_METHOD(generateKey:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  [RevenueHogAttestImpl generateKeyWithCompletion:^(NSString *keyId, NSString *code, NSString *message) {
    if (keyId != nil) {
      resolve(keyId);
    } else {
      reject(code, message, nil);
    }
  }];
}

RCT_EXPORT_METHOD(attestKey:(NSString *)keyId
                  challenge:(NSString *)challenge
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  [RevenueHogAttestImpl attestKey:keyId
                        challenge:challenge
                       completion:^(NSString *attestation, NSString *code, NSString *message) {
    if (attestation != nil) {
      resolve(attestation);
    } else {
      reject(code, message, nil);
    }
  }];
}

RCT_EXPORT_METHOD(requestIntegrityToken:(NSString *)nonce
                  cloudProjectNumber:(NSString *)cloudProjectNumber
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  reject(@"unsupported", @"Play Integrity is Android only.", nil);
}

RCT_EXPORT_METHOD(getDeviceContext:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  [RevenueHogContextImpl readWithCompletion:^(NSDictionary<NSString *, NSString *> *context) {
    resolve(context);
  }];
}

// Synchronous: configure() has to know before its first request.
RCT_EXPORT_SYNCHRONOUS_TYPED_METHOD(NSString *, automatedRun)
{
  return [RevenueHogAutomatedRun current];
}

#ifdef RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeRevenueHogAttestSpecJSI>(params);
}
#endif

@end
