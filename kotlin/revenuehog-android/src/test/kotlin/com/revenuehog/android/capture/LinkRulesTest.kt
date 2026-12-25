package com.revenuehog.android.capture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkRulesTest {
    private fun host(address: String) = LinkRules.read(address)?.host
    private fun tags(address: String) = LinkRules.read(address)?.let { it.source to it.campaign }

    // ── what is kept ────────────────────────────────────────────────────────

    @Test
    fun `a link from the web keeps its domain and its campaign, and nothing else`() {
        assertEquals(
            OpenedLink("web", "acme.com", "newsletter", "spring_sale"),
            LinkRules.read("https://Acme.com/orders/81?utm_source=newsletter&email=a@b.de&utm_campaign=spring_sale#me"),
        )
        assertEquals(OpenedLink("web", "acme.com", null, null), LinkRules.read("http://acme.com"))
    }

    @Test
    fun `a link of the app's own never says what it leads to`() {
        assertEquals(OpenedLink("app", null, "qr", null), LinkRules.read("acme://orders/81?utm_source=qr"))
        assertEquals(OpenedLink("app", null, null, null), LinkRules.read("ACME:orders"))
    }

    @Test
    fun `the domain in unusual addresses`() {
        assertEquals("acme.com", host("HTTPS://ACME.COM:8443/a"))
        assertEquals("acme.com", host("https://user:pass@acme.com/a@b"))
        assertEquals("acme.com", host("https://acme.com?a=//evil.com"))
        assertEquals("acme.com", host("https://acme.com#//evil.com"))
        assertNull(host("https:///path"))
        assertNull(host("https:acme.com"))
    }

    @Test
    fun `tags are read from the query, and only names of campaigns`() {
        assertEquals("spring sale" to "a+b", tags("https://acme.com/?utm_source=spring%20sale&utm_campaign=a+b"))
        assertEquals("the first one counts", "one" to null, tags("https://acme.com/?utm_source=one&utm_source=two"))
        assertEquals("Größe 1.2-x_y" to null, tags("https://acme.com/?utm_source=Gr%C3%B6%C3%9Fe%201.2-x_y"))
        assertEquals("behind the # it is the page's own", null to null, tags("https://acme.com/#utm_source=a"))
        assertEquals("a".repeat(40) to null, tags("https://acme.com/?utm_source=${"a".repeat(40)}&utm_campaign=${"b".repeat(41)}"))
        for (bad in listOf("", "%20", "a%40b.de", "%zz", "a/b", "a%0Ab", "<b>")) {
            assertEquals(bad, null to null, tags("https://acme.com/?utm_source=$bad"))
        }
    }

    // ── what does not count ─────────────────────────────────────────────────

    @Test
    fun `files and things that are no address`() {
        for (address in listOf("content://media/1", "file:///sdcard/a.pdf", "CONTENT://media/1", "", "acme.com", "/orders", ":")) {
            assertNull(address, LinkRules.read(address))
        }
    }

    @Test
    fun `the way back from a sign-in, by its scheme`() {
        for (scheme in listOf("fb1234567890", "fb1234567890pro", "com.googleusercontent.apps.123-abc", "msauth.com.acme.notes", "msauth", "db-abc123")) {
            assertTrue(scheme, LinkRules.isSignIn(scheme, emptySet()))
            assertNull(scheme, LinkRules.read("$scheme://auth"))
        }
        for (scheme in listOf("fb", "fbacme", "acme", "msauthenticator", "database", "https", "dbx")) {
            assertFalse(scheme, LinkRules.isSignIn(scheme, emptySet()))
        }
    }

    @Test
    fun `the way back from a sign-in, by its parameters`() {
        for (names in listOf(
            setOf("code", "state"), setOf("error", "state", "error_description"), setOf("access_token"), setOf("id_token"),
            setOf("oauth_token", "oauth_verifier"), setOf("oauth_verifier"), setOf("samlresponse", "relaystate"),
        )) assertTrue("$names", LinkRules.isSignIn("acme", names))
        for (names in listOf(setOf("code"), setOf("state"), setOf("error"), setOf("token"), emptySet())) {
            assertFalse("$names", LinkRules.isSignIn("acme", names))
        }
        assertNull(LinkRules.read("acme://auth?code=abc&state="))
        assertNull(LinkRules.read("acme://auth?SAMLResponse=abc&RelayState=1"))
        assertEquals("a voucher is no sign-in", "acme.com", host("https://acme.com/redeem?code=XMAS"))
    }

    @Test
    fun `a provider may put its answer behind the #`() {
        assertNull(LinkRules.read("https://acme.com/callback#access_token=abc&token_type=bearer"))
        assertNull(LinkRules.read("acme://auth?state=1#code=abc"))
        // An app that is a web page inside has a path and a question mark there.
        assertNull(LinkRules.read("x://y#/callback?code=1&state=2"))
        assertNull(LinkRules.read("https://acme.com/#/callback?id_token=abc"))
        assertEquals("acme.com", host("https://acme.com/#/orders?id=81"))
    }

    @Test
    fun `how Expo finds the computer that an app is developed on`() {
        for (address in listOf(
            "exp://192.168.1.2:8081", "exps://u.expo.dev/1", "exp+acme://expo-development-client/?url=http%3A%2F%2F192.168.1.2%3A8081",
            "acme://expo-development-client/?url=http%3A%2F%2F192.168.1.2%3A8081",
        )) assertNull(address, LinkRules.read(address))
        assertEquals("app", LinkRules.read("expenses://orders")?.kind)
    }

    // ── the event ───────────────────────────────────────────────────────────

    private val acme = OwnApp("com.acme.notes", linkDomains = { listOf("acme.com", "${"a".repeat(97)}.com") })

    @Test
    fun `the event holds what there is and nothing empty`() {
        assertEquals(
            mapOf("cold" to true, "kind" to "web", "host" to "acme.com", "campaign" to "spring"),
            LinkRules.event("https://acme.com/orders?utm_campaign=spring", cold = true, activity = null, acme),
        )
        assertEquals(
            mapOf("cold" to false, "kind" to "web"),
            LinkRules.event("https://example.com/", cold = false, "com.acme.notes.MainActivity", acme),
        )
        assertEquals(
            "too long for the server",
            mapOf("cold" to false, "kind" to "web"),
            LinkRules.event("https://${"a".repeat(97)}.com/", cold = false, activity = null, acme),
        )
    }

    @Test
    fun `a browser's web links say nothing about the page`() {
        val browser = OwnApp("com.acme.browser", linkDomains = { listOf("acme.com") }, opensEveryPage = { true })
        val page = "https://acme.com/?utm_source=newsletter&utm_campaign=spring"
        assertEquals(mapOf("cold" to true, "kind" to "web"), LinkRules.event(page, cold = true, activity = null, browser))
        assertEquals(
            mapOf("cold" to true, "kind" to "app", "source" to "newsletter"),
            LinkRules.event("acme://open?utm_source=newsletter", cold = true, activity = null, browser),
        )
    }

    @Test
    fun `only a domain with one part behind it can be a short link`() {
        fun key(address: String) = LinkRules.shortLink(address, acme)?.key
        assertEquals("Spring_24-a", key("https://go.acme.com/Spring_24-a?utm_source=x#top"))
        for (address in listOf(
            "https://go.acme.com", "https://go.acme.com/", "https://go.acme.com/a/b", "https://go.acme.com/a/", "https://go.acme.com//a",
            "https://go.acme.com/a%20b", "https://go.acme.com/a.html", "https://go.acme.com/é", "https://go.acme.com?/spring",
            "https://go.acme.com/" + "a".repeat(65), "acme://go.acme.com/spring", "acme:/spring",
            "https://go.acme.com/spring?code=1&state=2",
        )) assertNull(address, key(address))
        assertNull(LinkRules.shortLink("https://go.acme.com/spring", OwnApp("com.acme.browser", opensEveryPage = { true })))
    }

    @Test
    fun `a short link names the click only when it looks like one`() {
        fun click(address: String) = LinkRules.shortLink(address, acme)?.clickId
        assertEquals("01JFZ0000000000000000000AB", click("https://go.acme.com/a?b=1&rh_cid=01JFZ0000000000000000000AB#c"))
        for (address in listOf(
            "https://go.acme.com/a", "https://go.acme.com/a?rh_cid=secret", "https://go.acme.com/a#rh_cid=01JFZ0000000000000000000AB",
            "https://go.acme.com/a?my_rh_cid=01JFZ0000000000000000000AB",
        )) assertNull(address, click(address))
    }

    @Test
    fun `there is none for the way back from a library's page`() {
        assertNull(LinkRules.event("acme://paid", cold = false, "com.stripe.android.StripeBrowserLauncherActivity", acme))
        assertNull(LinkRules.event("content://media/1", cold = true, activity = null, acme))
    }
}
