# RevenueHog uses reflection only for the optional Play Billing listener
# helper. Keep the billing listener interface if the host app uses it.
-dontwarn com.android.billingclient.api.**

# Play Integrity is the SDK's one dependency, and a host app may exclude it.
# The SDK then never loads the class that uses it, but R8 still sees the
# references and would fail the build on the missing classes.
-dontwarn com.google.android.play.core.integrity.**
-dontwarn com.google.android.gms.tasks.**
