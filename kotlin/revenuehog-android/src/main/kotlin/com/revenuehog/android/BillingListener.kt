package com.revenuehog.android

import android.annotation.SuppressLint
import java.lang.reflect.Proxy

/**
 * The listener behind [RevenueHog.billingListener]. It reads Play Billing's
 * public classes by name, so the SDK does not depend on the library.
 */
internal object BillingListener {
    /**
     * A `PurchasesUpdatedListener` that tells [onPurchase] about every
     * purchase and [onResult] about the response code, and then calls
     * [delegate] with exactly what it was given itself. Whatever goes wrong
     * before that, the delegate is called. Throws when the app does not ship
     * Play Billing.
     */
    // Lint takes every name below com.android for a part of Android. This one
    // is Play Billing's public interface.
    @SuppressLint("PrivateApi")
    fun create(
        delegate: Any?,
        onPurchase: (purchaseToken: String, productId: String?) -> Unit,
        onResult: (responseCode: Int) -> Unit,
    ): Any {
        val listener = Class.forName("com.android.billingclient.api.PurchasesUpdatedListener")
        return Proxy.newProxyInstance(listener.classLoader, arrayOf(listener)) { proxy, method, args ->
            if (method.declaringClass == Any::class.java) {
                when (method.name) {
                    "hashCode" -> System.identityHashCode(proxy)
                    "equals" -> proxy === args?.getOrNull(0)
                    else -> "RevenueHog.billingListener"
                }
            } else {
                quietly { (args?.getOrNull(1) as? List<*>)?.forEach { purchase -> quietly { read(purchase, onPurchase) } } }
                quietly { args?.getOrNull(0)?.let { onResult(it.call("getResponseCode") as Int) } }
                if (delegate != null) quietly { method.invoke(delegate, *(args ?: emptyArray())) }
                null
            }
        }
    }

    private fun read(purchase: Any?, onPurchase: (String, String?) -> Unit) {
        val token = purchase?.call("getPurchaseToken") as? String ?: return
        val product = runCatching { (purchase.call("getProducts") as? List<*>)?.firstOrNull() as? String }.getOrNull()
        onPurchase(token, product)
    }

    private fun Any.call(getter: String): Any? = javaClass.getMethod(getter).invoke(this)

    /** Never breaks the app's purchase flow. */
    private inline fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: Throwable) {
        }
    }

    // ── response codes ──────────────────────────────────────────────────────

    const val OK = 0
    const val USER_CANCELED = 1

    /**
     * Why a purchase failed, in the words of the contract. The codes are the
     * constants of `BillingClient.BillingResponseCode`.
     */
    fun reason(responseCode: Int): String = when (responseCode) {
        12 -> "network" // NETWORK_ERROR
        3 -> "not_allowed" // BILLING_UNAVAILABLE: the country, an administrator, no way to pay
        4 -> "product_unavailable" // ITEM_UNAVAILABLE
        7 -> "already_owned" // ITEM_ALREADY_OWNED
        5, 8 -> "app_setup" // DEVELOPER_ERROR, ITEM_NOT_OWNED: a plan change that names a purchase nobody has
        // SERVICE_TIMEOUT, FEATURE_NOT_SUPPORTED, SERVICE_DISCONNECTED,
        // SERVICE_UNAVAILABLE and ERROR: Google Play itself did not answer,
        // or is too old.
        -3, -2, -1, 2, 6 -> "store_problem"
        else -> "unknown"
    }
}

/**
 * Remembers how the last purchases ended and who said so. An app that uses
 * [RevenueHog.billingListener] and reports the same end itself would otherwise
 * count it twice. Each report answers for one echo. SDK thread only.
 */
internal class PurchaseEnds {
    enum class Source { LISTENER, APP }

    private class End(val name: String, val product: String?, val from: Source, val tick: Long)

    private var ends = emptyList<End>()

    /** Whether the other source has told this already, else it is remembered. */
    fun isKnown(name: String, product: String?, from: Source, tick: Long): Boolean {
        ends = ends.filter { tick - it.tick <= SAME_END_MS }
        val known = ends.firstOrNull {
            it.name == name && it.from != from && (it.product == product || it.product == null || product == null)
        }
        ends = if (known != null) ends - known else ends + End(name, product, from, tick)
        return known != null
    }

    private companion object {
        /** How far apart the two can be about the same purchase. */
        const val SAME_END_MS = 30_000L
    }
}
