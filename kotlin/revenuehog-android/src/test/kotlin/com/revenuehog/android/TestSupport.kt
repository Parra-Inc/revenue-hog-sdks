package com.revenuehog.android

import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executor

internal class MemoryStore : KeyValueStore {
    private val values = mutableMapOf<String, String>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
}

internal data class Recorded(
    val url: String,
    val body: String,
    val headers: Map<String, String>,
) {
    val json: JSONObject get() = JSONObject(body.ifEmpty { "{}" })
}

/**
 * Scriptable transport. Responses are consumed in order; once the script
 * runs dry every request succeeds with 200. Negative values simulate a
 * network error (IOException). [bodies] feeds postForBody responses (the
 * paywall path), consumed in order alongside the status script.
 */
internal class FakeTransport(vararg script: Int) : Transport {
    private val script = script.toMutableList()
    val requests = mutableListOf<Recorded>()
    val bodies = mutableListOf<String>()

    override fun post(url: String, body: String, headers: Map<String, String>): Int {
        requests.add(Recorded(url, body, headers))
        val next = if (script.isEmpty()) 200 else script.removeAt(0)
        if (next < 0) throw IOException("network down")
        return next
    }

    /** Bodies for GET responses, consumed in order (status from the script). */
    val getBodies = mutableListOf<String>()

    override fun get(url: String, headers: Map<String, String>): TransportResponse {
        requests.add(Recorded(url, "", headers))
        val next = if (script.isEmpty()) 200 else script.removeAt(0)
        if (next < 0) throw IOException("network down")
        return TransportResponse(next, if (getBodies.isEmpty()) "" else getBodies.removeAt(0))
    }

    override fun postForBody(
        url: String,
        body: String,
        headers: Map<String, String>,
        timeoutMs: Int,
    ): TransportResponse {
        val status = post(url, body, headers)
        val responseBody = if (bodies.isEmpty()) "" else bodies.removeAt(0)
        return TransportResponse(status, responseBody)
    }
}

internal object TestSupport {
    const val NETWORK_ERROR = -1

    fun makeClient(
        transport: FakeTransport,
        store: KeyValueStore = MemoryStore(),
        now: () -> Long = { System.currentTimeMillis() },
        eventFlushDelayMs: Long = -1,
        scheduler: (Long, () -> Unit) -> Unit = { _, task -> task() },
        debuggable: Boolean = false,
    ): HogClient = HogClient(
        options = Options(baseUrl = "https://example.test", logLevel = LogLevel.SILENT),
        device = DeviceInfo(
            bundleId = "com.example.app",
            platform = "android",
            osVersion = "14",
            deviceModel = "Pixel 8",
            locale = "en_US",
            appVersion = "2.1.0",
            debuggable = debuggable,
        ),
        store = store,
        transport = transport,
        executor = Executor { it.run() }, // synchronous for deterministic tests
        backoffMs = { 0 },
        sleep = { },
        logSink = { },
        now = now,
        eventFlushDelayMs = eventFlushDelayMs,
        scheduler = scheduler,
    )
}
