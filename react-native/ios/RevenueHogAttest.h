#ifdef RCT_NEW_ARCH_ENABLED
#import <RevenueHogAttestSpec/RevenueHogAttestSpec.h>

@interface RevenueHogAttest : NSObject <NativeRevenueHogAttestSpec>
#else
#import <React/RCTBridgeModule.h>

@interface RevenueHogAttest : NSObject <RCTBridgeModule>
#endif

@end
