/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.util.JsonReader
import android.util.JsonToken
import io.silentsuite.sync.ui.settings.ProxySettingsValidation
import org.json.JSONObject
import java.io.StringReader

/** Version 1 of apps/web/app/lib/android-settings-channel.ts. */
internal object WebSettingsProtocol {
    const val BRIDGE = "silentSuiteAndroidSettings"
    private const val VERSION = 1
    private const val REQUEST_BYTES = 4096
    private const val REPLY_BYTES = 8192
    private val idPattern = Regex(
        "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}" +
            "|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff"
    )
    // Android's JsonReader also accepts some non-JSON tokens in strict mode. Restrict its
    // inputs to JSON punctuation, strings, booleans and whole numbers used by this protocol.
    private val wireToken = Regex("""[ \t\r\n]+|[{}:,]|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+"|true|false|-?(?:0(?![0-9])|[1-9][0-9]*)""")
    val transferUid = Regex("[A-Za-z0-9_-]{1,128}")
    val intervals = setOf(-1L, 900L, 1800L, 3600L, 7200L, 14400L, 86400L)

    enum class Error(val wire: String) {
        INVALID("invalid"), UNAVAILABLE("unavailable"), STALE("stale"), CANCELLED("cancelled"), FAILED("failed"),
        BLOCKED("blocked"), WEB_NOTES("webNotes"), CONTACTS_SYNC_PAUSED("contactsSyncPaused"), CONTACTS_SYNC_ENABLING("contactsSyncEnabling")
    }

    private enum class Shape { EMPTY, PRESENTATION, ENABLED, OWNER, HANDOFF, NETWORK, MODE, TYPE, INTERVAL, THEME, PROXY, START, ENTRY, COMMIT, STATUS, SYSTEM_PAGE, PAGE, IMPORT, EXPORT, DEVICE_REVIEW, SETUP }

    @Suppress("EnumEntryName") // Exact operation names are part of the wire contract.
    enum class Operation(private val shape: Shape = Shape.EMPTY) {
        readReminders(Shape.STATUS), setReminders(Shape.ENABLED), openExactAlarms, revokeReminders,
        beginReminders(Shape.START), stageReminder(Shape.ENTRY), commitReminders(Shape.COMMIT),
        resetSyncModes, enableMasterSync, installTasksOrg, installOpenTasks, hideTaskReminder, openBatterySettings,
        readTransfers(Shape.PAGE), importCollection(Shape.IMPORT), exportData(Shape.EXPORT),
        readPresentation(Shape.PRESENTATION), readNavigation, readDeviceSettings, readAccountSettings, readBirthdaysState,
        readSystemSync(Shape.SYSTEM_PAGE), syncSystemType(Shape.TYPE), openSystemApp(Shape.TYPE),
        refreshAfterInvitation, syncAll, openSyncOverview, openAccountPicker, addAccount, openSubscription, setUseWebHome(Shape.ENABLED),
        reviewWebAppData, syncNativeNotesForHandoff, beginNotesHandoff(Shape.OWNER), settleWebNotesHandoff(Shape.HANDOFF),
        setNotesEnabled(Shape.ENABLED), setNotesAutomaticNetwork(Shape.NETWORK), setNotesSyncNowNetwork(Shape.NETWORK),
        setConnectedCalendarsEnabled(Shape.ENABLED), setBirthdaysEnabled(Shape.ENABLED), setWidgetsEnabled(Shape.ENABLED), setSystemSync(Shape.MODE),
        openIntegrationPermissions(Shape.TYPE), setSyncInterval(Shape.INTERVAL), setSyncWifiOnly(Shape.ENABLED),
        setBackgroundRefresh(Shape.ENABLED),
        clearLegacyWifiNetwork, setPreferTasksOrg(Shape.ENABLED), openNotificationSettings,
        setChangeNotifications(Shape.ENABLED), setTheme(Shape.THEME), resetHints, recoverDeletedContacts,
        openUnsyncedNotes, reportProblem, requestFeature, openLicenses,
        setNativeProxy(Shape.PROXY), setDistrustSystemCertificates(Shape.ENABLED),
        resetCertificates, setLogToFile(Shape.ENABLED), setVerboseLogging(Shape.ENABLED),
        openSchedulingDiagnostics, openDebugInfo, reviewRemoveAccount, adoptSession,
        reviewDeviceSignOut(Shape.DEVICE_REVIEW), awaitDeviceSync,
        // Only the setup channel admits it; see WebSettingsChannel.
        saveSetupModes(Shape.SETUP);

        val syncRepair: Boolean get() = when (this) {
            resetSyncModes, enableMasterSync, installTasksOrg, installOpenTasks, hideTaskReminder, openBatterySettings -> true
            else -> false
        }

        val transfer: Boolean get() = this == readTransfers || this == importCollection || this == exportData

        fun accepts(args: Map<String, Any>): Boolean {
            val type = args["type"] == "calendar" || args["type"] == "contacts" || args["type"] == "tasks"
            return when (shape) {
                Shape.STATUS -> args.keys == setOf("takeRoute") && args["takeRoute"] is Boolean
                Shape.START -> args.keys == setOf("type", "count", "item", "limited", "revision") &&
                    (args["type"] == "calendar" || args["type"] == "tasks") && args["limited"] is Boolean &&
                    args["revision"] is String && (args["count"] as? Long ?: -1L) in 0L..128L &&
                    (args["item"] == "" || digest(args["item"]))
                Shape.ENTRY -> args.keys == setOf("lease", "index", "item", "slot", "title", "at", "wall", "offset") &&
                    id(args["lease"]) != null && digest(args["item"]) && digest(args["slot"]) &&
                    (args["index"] as? Long ?: -1L) in 0L..127L && args["at"] is Long && args["offset"] is Long &&
                    ((args["wall"] as? String)?.length ?: -1) in 0..23 &&
                    ((args["title"] as? String)?.toByteArray()?.size ?: -1) in 0..512
                Shape.COMMIT -> args.keys == setOf("lease") && id(args["lease"]) != null
                Shape.PAGE -> args.keys == setOf("offset") && (args["offset"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true
                Shape.IMPORT, Shape.EXPORT -> {
                    val uid = args["uid"] as? String
                    (type && args.keys == setOf("type", "uid") && uid != null && transferUid.matches(uid)) ||
                        (shape == Shape.EXPORT && args.keys == setOf("type") && (type || args["type"] == "zip"))
                }
                Shape.EMPTY -> args.isEmpty()
                Shape.PRESENTATION -> args.isEmpty() || args == mapOf("restored" to true)
                // The page's own unsynced count (-1: unknown) and, without a shared session, its own token.
                Shape.DEVICE_REVIEW -> args["webCount"] is Long && (args.keys == setOf("webCount") ||
                    args.keys == setOf("webCount", "webToken") &&
                    ((args["webToken"] as? String)?.toByteArray()?.size ?: -1) in 1..512)
                Shape.ENABLED -> args.keys == setOf("enabled") && args["enabled"] is Boolean
                Shape.OWNER -> args.keys == setOf("owner") && (args["owner"] == "native" || args["owner"] == "web")
                Shape.HANDOFF -> args.keys == setOf("attemptId", "result") &&
                    id(args["attemptId"]) != null && (args["result"] == "clean" || args["result"] == "blocked")
                Shape.NETWORK -> args.keys == setOf("policy") && (args["policy"] == "wifiOnly" || args["policy"] == "any")
                Shape.MODE -> args.keys == setOf("type", "mode") && type &&
                    (args["mode"] as? String) in setOf("both", "androidOnly", "webOnly")
                Shape.TYPE -> args.keys == setOf("type") && type
                Shape.SETUP -> args.keys == setOf("calendar", "contacts", "tasks") &&
                    args.values.all { it == "androidOnly" || it == "webOnly" }
                Shape.SYSTEM_PAGE -> args.keys == setOf("type", "offset", "revision") && type &&
                    (args["offset"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true &&
                    (args["revision"] as? Long)?.let { it >= 0L } == true
                Shape.INTERVAL -> args.keys == setOf("seconds") && (args["seconds"] as? Long) in intervals
                Shape.THEME -> args.keys == setOf("mode") && (args["mode"] as? String) in setOf("system", "light", "dark")
                Shape.PROXY -> args["enabled"] is Boolean &&
                    (args.keys == setOf("enabled") || args.keys == setOf("enabled", "endpoint") && endpoint(args["endpoint"]) != null)
            }
        }
    }

    data class Endpoint(val host: String, val port: Int)

    private fun endpoint(value: Any?): Endpoint? {
        val fields = value as? Map<*, *> ?: return null
        if (fields.keys != setOf("host", "port")) return null
        val host = fields["host"] as? String ?: return null
        val port = fields["port"] as? Long ?: return null
        if (host.length > 253 || !ProxySettingsValidation.isValidHost(host) || port !in 1L..65535L) return null
        return Endpoint(host, port.toInt())
    }

    data class Request(val id: String, val operation: Operation, val args: Map<String, Any>) {
        // Reminder publication also carries a type, but runs on any protected page.
        fun systemTypeOn(settings: Boolean): String? = when (operation) {
            Operation.readSystemSync, Operation.syncSystemType, Operation.openSystemApp -> string("type")
            Operation.openIntegrationPermissions -> if (settings) null else string("type")
            else -> null
        }

        fun allowedOn(path: String, settings: Boolean): Boolean = when (operation) {
            Operation.readPresentation, Operation.readNavigation, Operation.syncAll, Operation.openSyncOverview, Operation.readReminders, Operation.beginReminders,
            Operation.stageReminder, Operation.commitReminders, Operation.revokeReminders,
            Operation.reviewDeviceSignOut, Operation.awaitDeviceSync -> true
            Operation.readSystemSync, Operation.syncSystemType, Operation.openSystemApp -> path == "/${args["type"]}/"
            Operation.openIntegrationPermissions -> settings || path == "/${args["type"]}/"
            Operation.readTransfers, Operation.importCollection, Operation.exportData -> settings && path == "/settings/android/"
            Operation.refreshAfterInvitation -> settings && path == "/settings/sharing/"
            Operation.saveSetupModes -> false
            else -> settings && (!operation.syncRepair || path == "/settings/android/")
        }

        val enabled: Boolean get() = args.getValue("enabled") as Boolean
        val proxyEndpoint: Endpoint? get() = endpoint(args["endpoint"])
        fun string(key: String) = args.getValue(key) as String
        fun integer(key: String) = args.getValue(key) as Long
    }

    /** If the request has no unambiguous bounded ID, callers cannot reply. */
    fun decode(raw: String): Pair<String, Request?>? {
        if (raw.length > REQUEST_BYTES || raw.toByteArray(Charsets.UTF_8).size > REQUEST_BYTES) return null
        var offset = 0
        for (token in wireToken.findAll(raw)) {
            if (token.range.first != offset) return null
            offset = token.range.last + 1
        }
        if (offset != raw.length) return null
        val fields = try {
            JsonReader(StringReader(raw)).use { reader ->
                val result = readObject(reader, depth = 0)
                require(reader.peek() == JsonToken.END_DOCUMENT)
                result
            }
        } catch (_: Exception) {
            return null
        }
        val id = id(fields["id"]) ?: return null
        val operation = Operation.entries.firstOrNull { it.name == fields["operation"] }
        @Suppress("UNCHECKED_CAST") // readObject constructs all nested maps.
        val args = fields["args"] as? Map<String, Any>
        val request = if (fields.keys == setOf("version", "id", "operation", "args") &&
            fields["version"] == VERSION.toLong() && operation != null && args != null && operation.accepts(args))
            Request(id, operation, args)
        else null
        return id to request
    }

    private fun digest(value: Any?) = value is String && value.matches(Regex("[a-f0-9]{64}"))

    private fun id(value: Any?): String? = (value as? String)?.takeIf(idPattern::matches)

    private fun readObject(reader: JsonReader, depth: Int): Map<String, Any> {
        require(depth <= 2)
        val fields = mutableMapOf<String, Any>()
        reader.beginObject()
        while (reader.hasNext()) {
            val key = reader.nextName()
            require(key !in fields)
            fields[key] = when (reader.peek()) {
                JsonToken.BEGIN_OBJECT -> readObject(reader, depth + 1)
                JsonToken.STRING -> reader.nextString()
                JsonToken.NUMBER -> requireNotNull(reader.nextString().toLongOrNull())
                JsonToken.BOOLEAN -> reader.nextBoolean()
                else -> throw IllegalArgumentException("Invalid field type")
            }
        }
        reader.endObject()
        return fields
    }

    fun reply(id: String, result: JSONObject? = null, error: Error? = null): String? =
        JSONObject().put("version", VERSION).put("id", id).apply {
            put("ok", error == null)
            if (error == null) put("result", result ?: JSONObject.NULL)
            else put("error", error.wire)
        }.toString().takeIf { it.toByteArray(Charsets.UTF_8).size <= REPLY_BYTES }
}
