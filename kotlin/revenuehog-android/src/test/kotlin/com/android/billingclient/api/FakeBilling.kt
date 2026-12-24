/** The few public names of Play Billing the SDK reads, so its listener runs without the library. */
package com.android.billingclient.api

interface PurchasesUpdatedListener {
    fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase?>?)
}

class BillingResult(private val responseCode: Int) {
    fun getResponseCode(): Int = responseCode
}

class Purchase(private val purchaseToken: String?, private vararg val products: String) {
    fun getPurchaseToken(): String? = purchaseToken
    fun getProducts(): List<String> = products.asList()
}
