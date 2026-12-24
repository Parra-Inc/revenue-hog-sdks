package com.revenuehog.android

/** How chatty the SDK is. Errors are always swallowed — never thrown. */
enum class LogLevel { DEBUG, INFO, WARN, ERROR, SILENT }

/**
 * Optional knobs for [RevenueHog.configure].
 *
 * @property baseUrl API host — override for self-hosted deployments or dev.
 * @property logLevel defaults to [LogLevel.WARN].
 * @property enableChurnSurveyAutoTrigger when `true` (default),
 *   [RevenueHog.checkPurchasesForChurn] shows the churn survey the first time
 *   it sees a subscription with auto-renew off.
 * @property enableInTests when `false` (default) the SDK turns itself off
 *   under instrumented tests (Espresso, UI Automator, Compose tests),
 *   Robolectric, Firebase Test Lab (which runs the Play pre-launch report)
 *   and a monkey or test harness: [RevenueHog.configure] sends nothing,
 *   every call is a no-op and [RevenueHog.paywall] returns your fallback
 *   list. Set it to `true` to exercise the integration from a test.
 * @property enableAutomaticEvents when `false` the SDK records nothing by
 *   itself, and [RevenueHog.setAutomaticEventsEnabled] cannot turn it on.
 * @property automaticEvents the groups the SDK records by itself. All of
 *   [AutomaticEvent.STANDARD] by default.
 */
data class Options @JvmOverloads constructor(
    val baseUrl: String = "https://revenuehog.dev",
    val logLevel: LogLevel = LogLevel.WARN,
    val enableChurnSurveyAutoTrigger: Boolean = true,
    val enableInTests: Boolean = false,
    val enableAutomaticEvents: Boolean = true,
    val automaticEvents: Set<AutomaticEvent> = AutomaticEvent.STANDARD,
)

internal class Logger(
    private val level: LogLevel,
    private val sink: (String) -> Unit = { println("[revenuehog] $it") },
) {
    fun debug(message: String) = emit(LogLevel.DEBUG, message)
    fun info(message: String) = emit(LogLevel.INFO, message)
    fun warn(message: String) = emit(LogLevel.WARN, message)
    fun error(message: String) = emit(LogLevel.ERROR, message)

    private fun emit(at: LogLevel, message: String) {
        if (level == LogLevel.SILENT || at.ordinal < level.ordinal) return
        try {
            sink(message)
        } catch (_: Throwable) {
            // even logging must never crash the host app
        }
    }
}
