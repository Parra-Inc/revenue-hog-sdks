package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnAppTest {
    private fun app(id: String, launcher: String? = "$id.MainActivity", vararg domains: String) =
        OwnApp(id, { launcher }, { domains.asList() })

    // ── classes ─────────────────────────────────────────────────────────────

    @Test
    fun `activities the libraries of an app bring are not its own`() {
        val app = app("com.acme.notes")
        for (name in listOf(
            "com.acme.notes.MainActivity",
            "com.acme.notes.ui.settings.SettingsActivity",
            "com.acme.shared.PaywallActivity",
        )) assertTrue(name, app.wrote(name))
        for (name in listOf(
            "com.android.billingclient.api.ProxyBillingActivity",
            "com.google.android.gms.auth.api.signin.internal.SignInHubActivity",
            "com.google.android.gms.ads.AdActivity",
            "com.google.android.play.core.common.PlayCoreDialogWrapperActivity",
            "com.facebook.CustomTabActivity",
            "com.stripe.android.paymentsheet.PaymentSheetActivity",
            "com.applovin.adview.AppLovinFullscreenActivity",
            "com.unity3d.services.ads.adunit.AdUnitActivity",
            "com.canhub.cropper.CropImageActivity",
            "net.openid.appauth.RedirectUriReceiverActivity",
            "androidx.credentials.playservices.HiddenActivity",
            "com.acmecorp.sdk.WebActivity",
        )) assertFalse(name, app.wrote(name))
    }

    @Test
    fun `an app whose code has another name than its ID`() {
        val app = app("de.acme.notes.pro", launcher = "io.github.someone.notes.HomeActivity")
        assertTrue(app.wrote("io.github.someone.about.AboutActivity"))
        assertTrue(app.wrote("de.acme.WidgetActivity"))
        assertFalse("someone else on GitHub", app.wrote("io.github.canhub.CropActivity"))
    }

    @Test
    fun `a launcher that comes from an engine is the only screen of that owner`() {
        val app = app("com.acme.game", launcher = "com.unity3d.player.UnityPlayerActivity")
        assertTrue(app.wrote("com.unity3d.player.UnityPlayerActivity"))
        assertFalse(app.wrote("com.unity3d.services.ads.adunit.AdUnitActivity"))
        assertFalse(app("com.acme.site", "com.google.androidbrowserhelper.trusted.LauncherActivity").wrote("com.google.android.gms.ads.AdActivity"))
    }

    @Test
    fun `an app without a launcher, or with an ID of one word`() {
        assertTrue(app("com.acme.notes", launcher = null).wrote("com.acme.notes.ShareActivity"))
        assertTrue(app("notes", launcher = "notes.MainActivity").wrote("notes.MainActivity"))
        assertFalse(app("notes", launcher = "notes.MainActivity").wrote("notesapp.Other"))
        assertFalse(OwnApp().wrote("com.acme.MainActivity"))
    }

    @Test
    fun `a link is for a library when only its activities take it`() {
        val takers = mapOf(
            "acme-pay://done" to listOf("com.stripe.android.PayReturnActivity"),
            "acme://a" to listOf("com.acme.notes.MainActivity"),
            "acme://both" to listOf("com.stripe.android.PayReturnActivity", "com.acme.notes.MainActivity"),
        )
        val app = OwnApp("com.acme.notes", { "com.acme.notes.MainActivity" }, takers = { takers[it].orEmpty() })
        assertTrue(app.isForLibrary("acme-pay://done"))
        for (address in listOf("acme://a", "acme://both", "nobody://knows")) assertFalse(address, app.isForLibrary(address))
    }

    @Test
    fun `who a name belongs to`() {
        assertEquals("com.acme", OwnApp.owner("com.acme.notes"))
        assertEquals("com.acme", OwnApp.owner("com.acme"))
        assertEquals("uk.co.acme", OwnApp.owner("uk.co.acme.notes"))
        assertEquals("io.github.someone", OwnApp.owner("io.github.someone.notes"))
        for (name in listOf("", "notes", "io.github", "uk.co")) assertNull(name, OwnApp.owner(name))
    }

    // ── domains ─────────────────────────────────────────────────────────────

    @Test
    fun `only the domains in the manifest are the app's own`() {
        val app = app("com.acme.notes", domains = arrayOf("acme.com", "Links.Acme.com"))
        assertEquals("acme.com", app.domainOf("acme.com"))
        assertEquals("links.acme.com", app.domainOf("LINKS.acme.com"))
        for (host in listOf("www.acme.com", "example.com", "notacme.com", "")) assertNull(host, app.domainOf(host))
        assertNull("before Android 12 nobody knows", app("com.acme.notes").domainOf("acme.com"))
    }

    @Test
    fun `what a wildcard stands for is not sent`() {
        val app = app("com.acme.notes", domains = arrayOf("*.acme.com", "*.eu.acme.com", "shop.acme.com"))
        assertEquals("a customer's name", "acme.com", app.domainOf("globex.acme.com"))
        assertEquals("the closest one", "eu.acme.com", app.domainOf("globex.eu.acme.com"))
        assertEquals("shop.acme.com", app.domainOf("shop.acme.com"))
        assertNull(app.domainOf("evilacme.com"))
        assertNull("a browser opens everything", app("com.acme.browser", domains = arrayOf("*", "*.com")).domainOf("example.com"))
    }
}
