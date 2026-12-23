package io.silentsuite.sync.ui.webapp

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

class WebCalendarChoiceContractTest {
    @Test
    fun systemCommandsRequireTheMatchingTypeRoute() {
        val commands = setOf("readSystemSync", "syncSystemType", "openSystemApp")
        val transfers = setOf("readTransfers", "importCollection", "exportData")
        val shared = setOf("readPresentation", "readNavigation", "syncAll", "openSyncOverview", "readReminders", "beginReminders",
            "stageReminder", "commitReminders", "revokeReminders", "reviewDeviceSignOut", "awaitDeviceSync")
        for (op in WebSettingsProtocol.Operation.entries) {
            val request = WebSettingsProtocol.Request("id", op, mapOf("type" to "calendar"))
            val global = op.name in shared
            val system = op.name in commands || op.name == "openIntegrationPermissions"
            // The first-open choice runs only on the setup channel, never on an app or Settings page.
            val setup = op == WebSettingsProtocol.Operation.saveSetupModes
            assertEquals(if (system) "calendar" else null, request.systemTypeOn(settings = false))
            assertEquals(global || system,
                request.allowedOn("/calendar/", settings = false))
            assertEquals(global, request.allowedOn("/contacts/", settings = false))
            assertEquals(global, request.allowedOn("/notes/", settings = false))
            assertEquals(!setup && op.name !in commands && op.name !in transfers && !op.syncRepair && op != WebSettingsProtocol.Operation.refreshAfterInvitation,
                request.allowedOn("/settings/", settings = true))
            assertEquals(!setup && op.name !in commands && op.name !in transfers && !op.syncRepair, request.allowedOn("/settings/sharing/", settings = true))
            assertEquals(!setup && op.name !in commands && op != WebSettingsProtocol.Operation.refreshAfterInvitation,
                request.allowedOn("/settings/android/", settings = true))
            if (setup) assertFalse(request.allowedOn("/setup/", settings = false))
        }
    }

    @Test
    fun englishLabelsStayShortAndWrapInSafeActionOrder() {
        val parser = DocumentBuilderFactory.newInstance().newDocumentBuilder()
        val resources = parser.parse(File("src/main/res/values/strings.xml")).getElementsByTagName("string")
        val strings = (0 until resources.length).associate {
            val string = resources.item(it) as Element
            string.getAttribute("name") to string.textContent
        }
        assertEquals("Open to sync first", strings["web_calendar_open_to_sync"])
        assertEquals("Delete web app data", strings["web_calendar_delete_data"])
        assertEquals("Open it to sync", strings["web_calendar_open_kept"])
        assertEquals("Keep for now", strings["web_calendar_keep"])
        assertEquals("Delete earlier data", strings["web_calendar_delete_kept"])

        val layout = parser.parse(File("src/main/res/layout/dialog_web_calendar_actions.xml")).documentElement
        assertEquals("vertical", layout.getAttribute("android:orientation"))
        val buttons = (0 until layout.childNodes.length).mapNotNull { layout.childNodes.item(it) as? Element }
        assertEquals(listOf("open", "keep", "delete").map { "@+id/web_calendar_choice_$it" },
            buttons.map { it.getAttribute("android:id") })
        for (button in buttons) {
            assertEquals("false", button.getAttribute("android:textAllCaps"))
            assertEquals("false", button.getAttribute("app:textAllCaps"))
            assertEquals("false", button.getAttribute("android:singleLine"))
            assertEquals("none", button.getAttribute("android:ellipsize"))
            assertEquals("3", button.getAttribute("android:maxLines"))
        }
        assertEquals("@color/semantic_error", buttons.last().getAttribute("android:textColor"))
    }

    @Test
    fun allHostsUseTheSameThemedChoiceDialog() {
        val ui = File("src/main/java/io/silentsuite/sync/ui")
        val prompts = ui.resolve("webapp/WebCalendarPrompts.kt").readText()
        assertEquals(1, Regex("""\bMaterialAlertDialogBuilder\(""").findAll(prompts).count())
        assertTrue(prompts.substringAfter("fun endUse(").substringBefore("fun kept(").contains("choiceDialog("))
        assertTrue(prompts.substringAfter("fun kept(").substringBefore("private fun choiceDialog(").contains("choiceDialog("))
        val choice = prompts.substringAfter("private fun choiceDialog(").substringBefore("private fun confirmRecovery(")
        assertTrue(choice.contains("dialogBuilder(activity)"))
        assertTrue(choice.contains("DialogWebCalendarActionsBinding.inflate"))
        assertTrue(choice.contains("ContextThemeWrapper(activity, theme)"))
        assertTrue(choice.contains("applyStyle(R.style.AppTheme_Material3, true)"))

        for (host in listOf("AppSettingsActivity.kt", "AccountActivity.kt", "setup/PostLoginSetupActivity.kt", "webapp/WebCalendarNotice.kt")) {
            assertTrue("$host must use the shared end-use choice", ui.resolve(host).readText().contains("WebCalendarPrompts.endUse("))
        }
        for (host in listOf("AppSettingsActivity.kt", "webapp/WebCalendarNotice.kt")) {
            assertTrue("$host must use the shared kept-data choice", ui.resolve(host).readText().contains("WebCalendarPrompts.kept("))
        }
    }
}
