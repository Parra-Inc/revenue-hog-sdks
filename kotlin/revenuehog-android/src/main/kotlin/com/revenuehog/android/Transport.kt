package com.revenuehog.android

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** A response with its body, for the paths that read the answer. */
internal data class TransportResponse(
    val status: Int,
    val body: String,
    /** Seconds, from the header of that name. */
    val retryAfter: Long? = null,
)

/** Minimal HTTP seam so tests run without a network. */
internal interface Transport {
    /**
     * POSTs [body] and returns the HTTP status code. Throws [IOException]
     * on transport (network) failure only — HTTP error statuses are
     * returned, not thrown.
     */
    @Throws(IOException::class)
    fun post(url: String, body: String, headers: Map<String, String>): Int

    /**
     * POSTs [body] and returns status plus response body, within
     * [timeoutMs] (the paywall is the money path and resolves fast). The
     * default keeps old transports compiling; it discards the body.
     */
    @Throws(IOException::class)
    fun postForBody(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
    ): TransportResponse = TransportResponse(post(url, body, headers), "")

    /** GETs [url] (config reads such as the churn survey). */
    @Throws(IOException::class)
    fun get(url: String, headers: Map<String, String>): TransportResponse =
        throw IOException("GET not supported by this transport")
}

/** A year is enough, and nothing can be added to more than that. */
internal fun retryAfter(header: String?): Long? = header?.trim()?.toLongOrNull()?.coerceIn(0, 365 * 86_400L)

/** Plain HttpURLConnection — ships with the platform, zero dependencies. */
internal class HttpUrlConnectionTransport : Transport {
    override fun post(url: String, body: String, headers: Map<String, String>): Int =
        request(url, body, headers, 15_000, readBody = false).status

    override fun postForBody(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
    ): TransportResponse = request(url, body, headers, timeoutMs, readBody = true)

    override fun get(url: String, headers: Map<String, String>): TransportResponse {
        val connection = URL(url).openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = "GET"
            connection.connectTimeout = 15_000
            connection.readTimeout = 15_000
            for ((field, value) in headers) connection.setRequestProperty(field, value)
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            TransportResponse(status, stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: "")
        } finally {
            connection.disconnect()
        }
    }

    private fun request(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
        readBody: Boolean,
    ): TransportResponse {
        val connection = URL(url).openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = "POST"
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            connection.doOutput = true
            for ((field, value) in headers) connection.setRequestProperty(field, value)
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val responseBody = if (readBody) {
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            } else {
                ""
            }
            TransportResponse(status, responseBody, retryAfter(connection.getHeaderField("Retry-After")))
        } finally {
            connection.disconnect()
        }
    }
}
