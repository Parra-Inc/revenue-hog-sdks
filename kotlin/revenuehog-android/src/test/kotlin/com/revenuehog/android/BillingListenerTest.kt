package com.revenuehog.android

import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class BillingListenerTest {
    private val log = mutableListOf<String>()

    private class App(private val log: MutableList<String>, private val failure: Throwable? = null) : PurchasesUpdatedListener {
        var given: Pair<BillingResult, List<Purchase?>?>? = null

        override fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase?>?) {
            log.add("app ${result.getResponseCode()} ${purchases?.size}")
            given = result to purchases
            failure?.let { throw it }
        }
    }

    private fun listener(delegate: Any?) = BillingListener.create(
        delegate,
        onPurchase = { token, product -> log.add("purchase $token $product") },
        onResult = { log.add("result $it") },
    ) as PurchasesUpdatedListener

    @Test
    fun `purchases are attributed, the code is read, then the app hears of it`() {
        val app = App(log)
        val result = BillingResult(0)
        val purchases = listOf(Purchase("token_a", "pro_yearly", "extra"), Purchase("token_b"))
        listener(app).onPurchasesUpdated(result, purchases)
        assertEquals(listOf("purchase token_a pro_yearly", "purchase token_b null", "result 0", "app 0 2"), log)
        assertSame("the very same objects", result, app.given?.first)
        assertSame(purchases, app.given?.second)
    }

    @Test
    fun `a cancel comes without purchases`() {
        listener(App(log)).onPurchasesUpdated(BillingResult(1), null)
        assertEquals(listOf("result 1", "app 1 null"), log)
    }

    @Test
    fun `it works without a listener of the app`() {
        listener(null).onPurchasesUpdated(BillingResult(7), emptyList())
        assertEquals(listOf("result 7"), log)
    }

    @Test
    fun `a purchase nobody can read does not stop the others`() {
        listener(App(log)).onPurchasesUpdated(BillingResult(0), listOf(null, Purchase(null, "x"), Purchase("token", "pro")))
        assertEquals(listOf("purchase token pro", "result 0", "app 0 3"), log)
    }

    @Test
    fun `the app hears of it whatever goes wrong before`() {
        val broken = BillingListener.create(
            App(log),
            onPurchase = { _, _ -> throw IllegalStateException("storage") },
            onResult = { throw StackOverflowError() },
        ) as PurchasesUpdatedListener
        broken.onPurchasesUpdated(BillingResult(0), listOf(Purchase("a", "x"), Purchase("b", "y")))
        assertEquals(listOf("app 0 2"), log)
    }

    @Test
    fun `an app that throws does not reach Google's library`() {
        listener(App(log, failure = IllegalStateException("app"))).onPurchasesUpdated(BillingResult(6), null)
        assertEquals(listOf("result 6", "app 6 null"), log)
    }

    @Test
    fun `it behaves in a collection`() {
        val one = listener(null)
        val two = listener(null)
        assertTrue(one == one)
        assertFalse(one == two)
        assertEquals(one.hashCode(), one.hashCode())
        assertTrue(one in setOf(one, two))
        assertEquals("RevenueHog.billingListener", one.toString())
    }

    /** On the JVM nothing is configured, which is also what an app sees that forgot to. */
    @Test
    fun `the public function passes everything on before configure`() {
        val app = App(log)
        val wrapped = RevenueHog.billingListener(app) as PurchasesUpdatedListener
        wrapped.onPurchasesUpdated(BillingResult(1), listOf(Purchase("token", "pro")))
        assertEquals(listOf("app 1 1"), log)
    }

    @Test
    fun `every response code has a reason from the contract`() {
        val reasons = (-10..20).associateWith { BillingListener.reason(it) }
        assertEquals(
            mapOf(
                -3 to "store_problem", -2 to "store_problem", -1 to "store_problem", 2 to "store_problem",
                3 to "not_allowed", 4 to "product_unavailable", 5 to "app_setup", 6 to "store_problem",
                7 to "already_owned", 8 to "app_setup", 12 to "network",
            ),
            reasons.filterValues { it != "unknown" },
        )
    }
}
