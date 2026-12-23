package io.silentsuite.sync.ui.agenda

import android.graphics.Point
import android.os.SystemClock
import android.util.Log
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.junit.Assert.assertTrue
import org.junit.Test

class AgendaComparisonRuntimeTest {
    @Test
    fun preparedAgendaOpensAndScrollsAcrossDates() {
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val start = SystemClock.elapsedRealtime()
        ActivityScenario.launch(AgendaComparisonActivity::class.java).use {
            assertTrue(device.wait(Until.hasObject(By.text("Spring fair")), 10_000))
            // Includes test launch and accessibility polling. No cold-start inference.
            Log.i("AgendaComparison", "firstAccessibleMs=${SystemClock.elapsedRealtime() - start}")
            scrollTo(device, "Walk · moved to the river")
            scrollTo(device, "Workshop 21")
            scrollTo(device, "Spring fair", backwards = true)
        }
    }

    private fun scrollTo(device: UiDevice, title: String, backwards: Boolean = false) {
        // Compose can omit the scroll event UiScrollable expects. Check the visible text after each swipe.
        val bounds = requireNotNull(device.findObject(By.scrollable(true))).visibleBounds
        val x = bounds.centerX()
        val delta = bounds.height() / 4 * (if (backwards) -1 else 1)
        // Let the finger settle before lifting. A fling can skip the middle date entirely.
        val end = Point(x, bounds.centerY() - delta)
        val gesture = arrayOf(Point(x, bounds.centerY() + delta), end, end)
        val target = By.text(title)
        repeat(30) {
            if (device.hasObject(target)) return
            assertTrue("Swipe toward $title", device.swipe(gesture, 36))
            if (device.wait(Until.hasObject(target), 500)) return
        }
        assertTrue("Expected agenda entry: $title", device.hasObject(target))
    }
}
