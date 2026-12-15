package com.revenuehog.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AutomatedRunTest {
    private fun detect(signals: AutomatedRun.Signals, enableInTests: Boolean = false) =
        AutomatedRun.detect(signals, enableInTests)

    @Test
    fun anOrdinaryLaunchRuns() {
        assertNull(detect(AutomatedRun.Signals()))
    }

    @Test
    fun eachTestSignalTurnsItOff() {
        assertEquals(AutomatedRun.UNIT_TEST, detect(AutomatedRun.Signals(robolectric = true)))
        assertEquals(AutomatedRun.INSTRUMENTED_TEST, detect(AutomatedRun.Signals(instrumented = true)))
        assertEquals(AutomatedRun.TEST_LAB, detect(AutomatedRun.Signals(testLab = true)))
        assertEquals(AutomatedRun.MONKEY, detect(AutomatedRun.Signals(monkey = true)))
        assertEquals(AutomatedRun.MONKEY, detect(AutomatedRun.Signals(testHarness = true)))
    }

    /** Test Lab runs instrumented tests too; the more specific reason wins. */
    @Test
    fun theInstrumentedTestIsNamedBeforeTheLabItRunsIn() {
        assertEquals(
            AutomatedRun.INSTRUMENTED_TEST,
            detect(AutomatedRun.Signals(instrumented = true, testLab = true, testHarness = true)),
        )
    }

    @Test
    fun enableInTestsTurnsEveryCaseBackOn() {
        val everything = AutomatedRun.Signals(
            robolectric = true, instrumented = true, testLab = true, monkey = true, testHarness = true,
        )
        assertNull(detect(everything, enableInTests = true))
    }

    @Test
    fun theRunnerArgumentTurnsItBackOn() {
        assertNull(detect(AutomatedRun.Signals(instrumented = true, enableArgument = true)))
    }

    @Test
    fun onlyTheRobolectricFingerprintCountsAsRobolectric() {
        assertTrue(AutomatedRun.isRobolectric("robolectric"))
        assertFalse(AutomatedRun.isRobolectric("google/sdk_gphone64_arm64/emu64a:15/AE3A/1:userdebug/dev-keys"))
        assertFalse(AutomatedRun.isRobolectric(null))
    }

    @Test
    fun theArgumentReadsAsOnOnlyForYesValues() {
        for (value in listOf("1", "true", "TRUE", " yes ")) assertTrue(value, AutomatedRun.isOn(value))
        for (value in listOf("0", "false", "", "no", null)) assertFalse("$value", AutomatedRun.isOn(value))
    }

    @Test
    fun everyReasonExplainsItselfAndNamesTheSwitch() {
        for (reason in AutomatedRun.values()) {
            assertTrue(reason.message.startsWith("Off for this launch: "))
            assertTrue(reason.message.contains("Nothing is sent."))
            assertTrue(reason.message.contains("enableInTests"))
            assertFalse(reason.message.contains("—"))
        }
        assertTrue(AutomatedRun.INSTRUMENTED_TEST.message.contains("revenuehogEnableInTests=true"))
    }
}
