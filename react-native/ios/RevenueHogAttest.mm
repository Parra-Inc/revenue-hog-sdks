#import "RevenueHogAttest.h"

#import <React/RCTInvalidating.h>

// Built as a framework (use_frameworks!) the Swift header lives under the
// module name; built as a static library it sits next to the sources.
#if __has_include(<RevenueHogReactNative/RevenueHogReactNative-Swift.h>)
#import <RevenueHogReactNative/RevenueHogReactNative-Swift.h>
#else
#import "RevenueHogReactNative-Swift.h"
#endif

@interface RevenueHogAttest () <RCTInvalidating>
@end

// Primitives only: the enrollment protocol lives in TypeScript
// (src/attestation.ts), where it is tested without a device.
@implementation RevenueHogAttest {
  RevenueHogAutomaticEvents *_automaticEvents;
}

// Set by React Native. Reaches JavaScript on the old and the new architecture.
@synthesize callableJSModules = _callableJSModules;

RCT_EXPORT_MODULE()

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

- (instancetype)init
{
  if (self = [super init]) {
    __weak RevenueHogAttest *weakSelf = self;
    _automaticEvents = [[RevenueHogAutomaticEvents alloc] initWithEmit:^(NSString *event, id payload) {
      [weakSelf.callableJSModules invokeModule:@"RCTDeviceEventEmitter"
                                        method:@"emit"
                                      withArgs:@[ event, payload ]];
    }];
  }
  return self;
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

RCT_EXPORT_METHOD(automaticEventsSupported:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  resolve(@([RevenueHogAutomaticEvents isSupported]));
}

RCT_EXPORT_METHOD(startAutomaticEvents:(NSArray<NSString *> *)names
                  methodWrapping:(BOOL)methodWrapping
                  statuses:(NSString *)statuses)
{
  [_automaticEvents startWithNames:names methodWrapping:methodWrapping statuses:statuses];
}

RCT_EXPORT_METHOD(stopAutomaticEvents)
{
  [_automaticEvents stop];
}

// Android only. Here the system shows the prompt, and the capture sees it.
RCT_EXPORT_METHOD(reviewPromptRequested) {}

RCT_EXPORT_METHOD(configured:(double)at)
{
  [_automaticEvents configuredAt:at];
}

RCT_EXPORT_METHOD(setOwnPages:(NSArray<NSString *> *)pages)
{
  [_automaticEvents setOwnPages:pages];
}

// Synchronous, both from memory: whether a link that JavaScript finds at its
// start is old news, and what may be said about one, is asked when it comes.
RCT_EXPORT_SYNCHRONOUS_TYPED_METHOD(NSNumber *, isReload)
{
  return @([_automaticEvents isReload]);
}

RCT_EXPORT_SYNCHRONOUS_TYPED_METHOD(NSNumber *, isBrowser)
{
  return @([RevenueHogAutomaticEvents isBrowser]);
}

RCT_EXPORT_METHOD(isGuestAccount:(NSString *)userId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  resolve([RevenueHogContextImpl isGuestAccount:userId]);
}

RCT_EXPORT_METHOD(messageKeys:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSError *error = nil;
  NSString *keys = [RevenueHogMessageKeys readAndReturnError:&error];
  if (keys != nil) {
    resolve(keys);
  } else {
    reject(@"failed", error.localizedDescription, error);
  }
}

RCT_EXPORT_METHOD(keepMessageKeys:(NSString *)text
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
  NSError *error = nil;
  if ([RevenueHogMessageKeys keep:text error:&error]) {
    resolve(nil);
  } else {
    reject(@"failed", error.localizedDescription, error);
  }
}

RCT_EXPORT_METHOD(newMessageKey:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject)
{
  NSError *error = nil;
  NSString *key = [RevenueHogMessageKeys randomKeyAndReturnError:&error];
  if (key != nil) {
    resolve(key);
  } else {
    reject(@"failed", error.localizedDescription, error);
  }
}

// JavaScript is reloaded, or React Native goes away.
- (void)invalidate
{
  [_automaticEvents stop];
}

#ifdef RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeRevenueHogAttestSpecJSI>(params);
}
#endif

@end
