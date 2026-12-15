package com.revenuehog.android

import android.app.Application
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Records what the SDK sees at the moment an app would call configure(). */
class ProbeApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        atOnCreate = AutomatedRun.liveSignals(this)
        RevenueHog.configure(this)
        installIdAfterConfigure = RevenueHog.installId
    }

    companion object {
        @Volatile var atOnCreate: AutomatedRun.Signals? = null
        @Volatile var installIdAfterConfigure: String? = "unset"
    }
}

/**
 * Runs on a device or an emulator (`./gradlew connectedAndroidTest`). The
 * JVM tests cover the decision; this proves the signal is really there.
 */
@RunWith(AndroidJUnit4::class)
class AutomatedRunInstrumentedTest {
    @Test
    fun anInstrumentedTestIsSeenFromApplicationOnCreate() {
        val signals = ProbeApplication.atOnCreate
        assertTrue("Application.onCreate did not run", signals != null)
        assertTrue("instrumentation not seen in onCreate: $signals", signals!!.instrumented)
        assertEquals(AutomatedRun.INSTRUMENTED_TEST, AutomatedRun.detect(signals, enableInTests = false))
    }

    @Test
    fun configureInAnInstrumentedTestLeavesTheSdkOff() {
        assertNull(ProbeApplication.installIdAfterConfigure)
        // Every call is a quiet no-op.
        RevenueHog.identify("user_1")
        RevenueHog.track("onboarding_step", mapOf("step" to "welcome", "index" to 0))
        RevenueHog.flush()
        assertNull(RevenueHog.installId)
    }

    @Test
    fun theLiveSignalsSeeThisRunLater() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val signals = AutomatedRun.liveSignals(context)
        assertTrue(signals.instrumented)
        assertTrue("an emulator is not Robolectric", !signals.robolectric)
    }
}
