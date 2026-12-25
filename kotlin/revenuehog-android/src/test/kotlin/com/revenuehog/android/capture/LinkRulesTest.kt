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
        for (scheme in listOf("fb1234567890", "com.googleusercontent.apps.123-abc", "msauth.com.acme.notes", "msauth", "db-abc123")) {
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
            setOf("oauth_token", "oauth_verifier"), setOf("oauth_verifier"), setOf("SAMLResponse", "RelayState"),
        )) assertTrue("$names", LinkRules.isSignIn("acme", names))
        for (names in listOf(setOf("code"), setOf("state"), setOf("error"), setOf("token"), setOf("Code", "State"), emptySet())) {
            assertFalse("$names", LinkRules.isSignIn("acme", names))
        }
    }

    @Test
    fun `a provider may put its answer behind the #`() {
        assertNull(LinkRules.read("https://acme.com/callback#access_token=abc&token_type=bearer"))
        assertNull(LinkRules.read("acme://auth?state=1#code=abc"))
        assertNull(LinkRules.read("acme://auth?code=abc&state="))
        assertEquals("a voucher is no sign-in", "acme.com", host("https://acme.com/redeem?code=XMAS"))
    }
}
