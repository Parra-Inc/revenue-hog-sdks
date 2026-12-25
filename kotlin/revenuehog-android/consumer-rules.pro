# RevenueHog reads Play Billing by name (billingListener and
# checkPurchasesForChurn), so that it needs no dependency on it. In a minified
# app R8 would rename what it looks for. The rules match nothing in an app
# without Play Billing.
-keep interface com.android.billingclient.api.PurchasesUpdatedListener { *; }
-keepclassmembers class com.android.billingclient.api.BillingResult {
    int getResponseCode();
}
-keepclassmembers class com.android.billingclient.api.Purchase {
    java.lang.String getPurchaseToken();
    java.util.List getProducts();
    boolean isAutoRenewing();
}
-dontwarn com.android.billingclient.api.**

# It asks Firebase Authentication by name as well, whether an ID is the one of
# an anonymous account.
-keepnames class com.google.firebase.auth.FirebaseAuth
-keepclassmembers class com.google.firebase.auth.FirebaseAuth {
    public static com.google.firebase.auth.FirebaseAuth getInstance();
    public com.google.firebase.auth.FirebaseUser getCurrentUser();
}
-keepnames class com.google.firebase.auth.FirebaseUser
-keepclassmembers class com.google.firebase.auth.FirebaseUser {
    public java.lang.String getUid();
    public boolean isAnonymous();
}

# Play Integrity is the SDK's one dependency, and a host app may exclude it.
# The SDK then never loads the class that uses it, but R8 still sees the
# references and would fail the build on the missing classes.
-dontwarn com.google.android.play.core.integrity.**
-dontwarn com.google.android.gms.tasks.**

# One class of the SDK listens to AndroidX's activities. In an app without
# AndroidX it does nothing, and R8 would fail the build on what it misses.
-dontwarn androidx.core.app.OnNewIntentProvider
-dontwarn androidx.core.util.Consumer
