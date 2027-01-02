package com.revenuehog.android

import com.revenuehog.android.capture.OwnApp
import com.revenuehog.android.messages.Kept
import com.revenuehog.android.messages.MessageFiles
import com.revenuehog.android.messages.MessageHub
import com.revenuehog.android.messages.MessageThreads
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor

/** Synchronized because enrollment tests touch it from a second thread. */
internal class MemoryStore : ErasableStore {
    private val values = mutableMapOf<String, String>()

    val keys: Set<String> @Synchronized get() = values.keys.toSet()

    @Synchronized
    override fun eraseAllBut(keys: Set<String>) {
        values.keys.retainAll(keys)
    }

    @Synchronized
    override fun get(key: String): String? = values[key]

    @Synchronized
    override fun put(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }

    /** What the next process finds when this one ends now. */
    @Synchronized
    fun copy() = MemoryStore().also { it.values.putAll(values) }
}

/** A file that can refuse to be read or written. */
internal class MemoryKept : Kept {
    var text = ""
    var isLocked = false
    var isFull = false

    override fun read(): String? = if (isLocked) null else text

    override fun write(text: String): Boolean {
        if (isLocked || isFull) return false
        this.text = text
        return true
    }
}

/** Loses the next [lost] writes and says nothing, as the real store does when a write fails. */
internal class LossyStore : KeyValueStore {
    private val values = MemoryStore()
    var lost = 0

    override fun get(key: String): String? = values.get(key)

    override fun put(key: String, value: String?) {
        if (lost > 0) lost-- else values.put(key, value)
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

    /** What happens while the caller waits for the answer. */
    var onPost: () -> Unit = { }

    @Synchronized
    override fun post(url: String, body: String, headers: Map<String, String>): Int {
        requests.add(Recorded(url, body, headers))
        onPost()
        val next = if (script.isEmpty()) 200 else script.removeAt(0)
        if (next < 0) throw IOException("network down")
        return next
    }

    /** Bodies for GET responses, consumed in order (status from the script). */
    val getBodies = mutableListOf<String>()

    @Synchronized
    override fun get(url: String, headers: Map<String, String>): TransportResponse {
        requests.add(Recorded(url, "", headers))
        val next = if (script.isEmpty()) 200 else script.removeAt(0)
        if (next < 0) throw IOException("network down")
        return TransportResponse(next, if (getBodies.isEmpty()) "" else getBodies.removeAt(0))
    }

    @Synchronized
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

/** Holds everything back until it is told to go, like a thread that waits for the network. */
internal class HeldExecutor : Executor {
    private val waiting = ArrayDeque<Runnable>()

    override fun execute(task: Runnable) {
        waiting.addLast(task)
    }

    fun go() {
        while (waiting.isNotEmpty()) waiting.removeFirst().run()
    }
}

/**
 * Scriptable IntegrityService. [failures] are thrown in order; once they
 * run dry every call succeeds with the same token.
 */
internal class FakeIntegrityService : IntegrityService {
    var supported = true
    val failures = mutableListOf<Throwable>()
    val calls = mutableListOf<Pair<String, Long>>()

    /** Opens when a call arrives. */
    val entered = CountDownLatch(1)

    /** When set, a call parks here until it opens (slow enrollment). */
    var hold: CountDownLatch? = null

    override val isSupported: Boolean get() = supported

    override fun requestToken(nonce: String, cloudProjectNumber: Long): String {
        val failure = synchronized(this) {
            calls.add(nonce to cloudProjectNumber)
            if (failures.isEmpty()) null else failures.removeAt(0)
        }
        entered.countDown()
        hold?.await()
        failure?.let { throw it }
        return TOKEN
    }

    companion object {
        const val TOKEN = "integrity-token"
    }
}

internal object TestSupport {
    const val NETWORK_ERROR = -1

    /**
     * Enrollment is off unless a test asks for it: the default integrity
     * service is the unsupported one, so tests about anything else see no
     * enrollment traffic. It runs on the calling thread unless a test
     * passes its own [enrollmentExecutor].
     */
    fun makeClient(
        transport: Transport,
        store: KeyValueStore = MemoryStore(),
        now: () -> Long = { System.currentTimeMillis() },
        eventFlushDelayMs: Long = -1,
        scheduler: (Long, () -> Unit) -> Unit = { _, task -> task() },
        debuggable: Boolean = false,
        integrity: IntegrityService = UnsupportedIntegrityService,
        isEmulator: Boolean = false,
        enrollmentWaitMs: Long = 5_000,
        enrollmentExecutor: Executor = Executor { it.run() },
        executor: Executor = Executor { it.run() }, // synchronous for deterministic tests
        device: DeviceInfo = DeviceInfo(
            bundleId = "com.example.app",
            platform = "android",
            osVersion = "14",
            deviceModel = "Pixel 8",
            locale = "en_US",
            appVersion = "2.1.0",
            debuggable = debuggable,
        ),
        openContext: () -> OpenContext = { OpenContext() },
        enableAutomaticEvents: Boolean = true,
        automaticEvents: Set<AutomaticEvent> = AutomaticEvent.STANDARD,
        stateExecutor: Executor = executor,
        elapsed: () -> Long = now,
        refusals: Refusals = Refusals(),
        onAutomaticEvents: (Boolean) -> Unit = { },
        app: OwnApp = OwnApp(),
        guestAccount: (String) -> Boolean? = { null },
        messageFiles: MessageFiles = MessageFiles(MemoryKept(), MemoryKept()),
        messageHub: MessageHub = MessageHub(),
        messageThreads: MessageThreads = MessageThreads(executor, executor) { _, _ -> { } },
        isInFront: () -> Boolean = { true },
        logSink: ((String) -> Unit)? = null,
    ): HogClient = HogClient(
        options = Options(
            baseUrl = "https://example.test",
            logLevel = if (logSink == null) LogLevel.SILENT else LogLevel.DEBUG,
            enableAutomaticEvents = enableAutomaticEvents,
            automaticEvents = automaticEvents,
        ),
        device = device,
        store = store,
        transport = transport,
        executor = executor,
        backoffMs = { 0 },
        sleep = { },
        logSink = logSink ?: { },
        now = now,
        eventFlushDelayMs = eventFlushDelayMs,
        scheduler = scheduler,
        integrity = integrity,
        isEmulator = isEmulator,
        enrollmentWaitMs = enrollmentWaitMs,
        enrollmentExecutor = enrollmentExecutor,
        openContext = openContext,
        stateExecutor = stateExecutor,
        elapsed = elapsed,
        refusals = refusals,
        onAutomaticEvents = onAutomaticEvents,
        app = app,
        guestAccount = guestAccount,
        messageFiles = messageFiles,
        messageHub = messageHub,
        messageThreads = messageThreads,
        isInFront = isInFront,
    )
}
