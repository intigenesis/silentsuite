/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.Application
import android.app.usage.UsageStatsManager
import android.content.*
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.MutableLiveData
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import at.bitfire.ical4android.TaskProvider.ProviderName
import at.bitfire.vcard4android.ContactsStorageException
import io.silentsuite.sync.*
import io.silentsuite.sync.Constants.KEY_ACCOUNT
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SyncStops
import io.silentsuite.sync.ui.notes.SensitiveClip
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class DebugInfoActivity : BaseActivity() {

    internal lateinit var tvReport: TextView
    internal lateinit var report: String

    internal var reportFile: File? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        setContentView(R.layout.activity_debug_info)
        tvReport = findViewById(R.id.text_report)

        val model = ViewModelProvider(this).get(ReportViewModel::class.java)
        model.reportData.observe(this) { data ->
            if (data != null) {
                report = data
                tvReport.text = report
                if (intent.getBooleanExtra(KEY_SHOW_COPY, false)) {
                    findViewById<View>(R.id.copy_debug_info).apply {
                        visibility = View.VISIBLE
                        setOnClickListener {
                            if (SensitiveClip.copy(this@DebugInfoActivity, getString(R.string.debug_info_title), data) &&
                                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU)
                                Toast.makeText(this@DebugInfoActivity, R.string.notes_held_copied, Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        }
        if (savedInstanceState == null) {
            model.generateReport(intent.extras)
        }
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.activity_debug_info, menu)
        return true
    }


    fun onShare(item: MenuItem) {
        val sendIntent = Intent().apply {
            action = Intent.ACTION_SEND
            putExtra(Intent.EXTRA_TEXT, report)
            type = "text/plain"
        }
        startActivity(Intent.createChooser(sendIntent, "Share debug info"))
    }


    internal class ReportViewModel(application: Application) : AndroidViewModel(application) {
        val reportData = MutableLiveData<String>()

        fun generateReport(extras: Bundle?) {
            viewModelScope.launch {
                val result = withContext(Dispatchers.IO) {
                    if (extras?.getBoolean(KEY_SCHEDULING_ONLY) == true) SchedulingDiagnostics.report(getApplication<Application>()) else buildReport(extras)
                }
                reportData.value = result
            }
        }

        @SuppressLint("MissingPermission")
        private fun buildReport(extras: Bundle?): String {
            var throwable: Throwable? = null
            var logs: String? = null
            var account: Account? = null
            var phase: String? = null

            if (extras != null) {
                throwable = extras.getSerializable(KEY_THROWABLE) as Throwable?
                logs = extras.getString(KEY_LOGS)
                account = extras.getParcelable(KEY_ACCOUNT)
                phase = if (extras.containsKey(KEY_PHASE)) getApplication<Application>().getString(extras.getInt(KEY_PHASE)) else null
            }

            val context = getApplication<Application>()
            val report = StringBuilder("--- BEGIN DEBUG INFO ---\n")

            // begin with most specific information

            val now = System.currentTimeMillis()
            report.append(synchronizationInfo(phase, extras?.getString(KEY_SYNC_AUTHORITY), App.addressBooksAuthority))
            extras?.getLong(KEY_ERROR_AT, 0)?.takeIf { it > 0 }?.let {
                report.append("Error occurred: ").append(age(it, now)).append("\n")
            }
            if (account != null)
                report.append("Account: [redacted]\n")

            if (throwable is com.etebase.client.exceptions.HttpException) {
                report.append("\nHTTP ERROR:\n").append(throwable.javaClass.name).append("\n")
            }

            if (throwable != null)
                report.append("\nEXCEPTION:\n")
                        .append(exceptionDetails(throwable)).append("\n")

            if (logs != null)
                report.append("\nLOGS:\n[redacted from shared debug report]\n")

            report.append("\nSOFTWARE INFORMATION\n" + "SilentSuite version: ").append(BuildConfig.VERSION_NAME).append(" (").append(BuildConfig.VERSION_CODE).append(")\n")
            extras?.getString(KEY_WEB_RECOVERY)?.let { reason ->
                // The reason is a fixed enum name; the provider is a package name and version only.
                val provider = runCatching { WebViewCompat.getCurrentWebViewPackage(context) }.getOrNull()
                report.append("Web app: could not open (").append(reason).append(")\n")
                    .append("WebView: ").append(provider?.let { "${it.packageName} ${it.versionName}" } ?: "none").append("\n")
            }

            report.append(optional { appInstallInfo(context, now) })
            report.append("CONFIGURATION\n")
            // power saving
            val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager?
            if (powerManager != null)
                report.append("Battery optimization exemption: ")
                        .append(if (powerManager.isIgnoringBatteryOptimizations(BuildConfig.APPLICATION_ID)) "yes" else "no")
                        .append("\n")
            // permissions
            for (permission in arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS, Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR) + ProviderName.OpenTasks.permissions + ProviderName.TasksOrg.permissions)
                report.append(permission).append(" permission: ")
                        .append(if (ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED) "granted" else "denied")
                        .append("\n")
            report.append(optional { backgroundInfo(context) })
            // system-wide sync settings
            report.append("System-wide synchronization: ")
                    .append(if (ContentResolver.getMasterSyncAutomatically()) "automatically" else "manually")
                    .append("\n")
            // main accounts
            val accountManager = AccountManager.get(context)
            for ((idx, acct) in accountManager.getAccountsByType(context.getString(R.string.account_type)).withIndex())
                try {
                    val settings = AccountSettings(context, acct)
                    report.append("Account #").append(idx + 1).append("\n" + "  Address book sync. interval: ").append(syncStatus(settings, App.addressBooksAuthority)).append("\n" + "  Calendar     sync. interval: ").append(syncStatus(settings, CalendarContract.AUTHORITY)).append("\n" + "  OpenTasks    sync. interval: ").append(syncStatus(settings, ProviderName.OpenTasks.authority)).append("\n" + "  Tasks.org    sync. interval: ").append(syncStatus(settings, ProviderName.TasksOrg.authority)).append("\n" + "  WiFi only: ").append(settings.syncWifiOnly)
                    if (settings.syncWifiOnlySSID != null)
                        report.append(", SSID configured: yes")
                    report.append("\n  [CardDAV] Contact group method: ").append(settings.groupMethod)
                            .append("\n           Manage calendar colors: ").append(settings.manageCalendarColors)
                            .append("\n")
                    report.append(optional { syncHistory(context, acct, now) })
                } catch (e: InvalidAccountException) {
                    report.append("Account #").append(idx + 1).append(" is invalid (unsupported settings version) or does not exist\n")
                }

            // address book accounts
            for ((idx, acct) in accountManager.getAccountsByType(App.addressBookAccountType).withIndex())
                try {
                    val addressBook = LocalAddressBook(context, acct, null)
                    report.append("Address book account #").append(idx + 1).append("\n" + "  Main account: [redacted]\n" + "  URL configured: ").append(addressBook.url != null).append("\n" + "  Sync automatically: ").append(ContentResolver.getSyncAutomatically(acct, ContactsContract.AUTHORITY)).append("\n")
                } catch (e: ContactsStorageException) {
                    report.append("Address book account #").append(idx + 1).append(" is invalid\n")
                }

            report.append("\n")

            // Settings DB dump removed — settings migrated to SharedPreferences
            report.append("\n")

            // Legacy Requery database dump removed

            report.append(optional { processExits(context, now) })

            report.append("SYSTEM INFORMATION\n" + "Android version: ").append(Build.VERSION.RELEASE).append(" (API ").append(Build.VERSION.SDK_INT).append(")\n")
                    .append("Security patch: ").append(Build.VERSION.SECURITY_PATCH).append("\n\n")

            report.append("--- END DEBUG INFO ---\n")
            return report.toString()
        }

        /** One part of the report. A part that can't be read on this device must not cost the user the rest. */
        private fun optional(part: () -> String): String = try {
            part()
        } catch (e: Exception) {
            "(not readable: ${e.javaClass.simpleName})\n"
        }

        private fun appInstallInfo(context: Context, now: Long): String {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            return "Installed: ${age(info.firstInstallTime, now)}, last updated: ${age(info.lastUpdateTime, now)}\n"
        }

        /** What decides whether Android lets a background sync start and finish. */
        private fun backgroundInfo(context: Context): String = buildString {
            val power = context.getSystemService(PowerManager::class.java)
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            appendLine("Background use restricted: ${yesNo(context.getSystemService(ActivityManager::class.java).isBackgroundRestricted)}")
            appendLine("App standby bucket: ${standbyBucket(context.getSystemService(UsageStatsManager::class.java).appStandbyBucket)}")
            appendLine("Battery saver: ${yesNo(power.isPowerSaveMode)}, device idle: ${yesNo(power.isDeviceIdleMode)}")
            appendLine("Data saver applies: ${yesNo(connectivity.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED)}")
            val network = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
            appendLine("Network now: " + if (network == null) "none" else listOf(
                "internet confirmed: ${yesNo(network.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))}",
                "metered: ${yesNo(!network.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))}",
                "VPN: ${yesNo(network.hasTransport(NetworkCapabilities.TRANSPORT_VPN))}",
            ).joinToString())
        }

        private fun syncHistory(context: Context, account: Account, now: Long): String = buildString {
            val store = SyncStatusStore(context)
            val tasks = listOf(ProviderName.TasksOrg.authority, ProviderName.OpenTasks.authority)
            for ((label, service, authorities) in listOf(
                Triple("Contacts", SyncStatusStore.Service.CONTACTS, listOf(App.addressBooksAuthority)),
                Triple("Calendar", SyncStatusStore.Service.CALENDAR, listOf(CalendarContract.AUTHORITY)),
                Triple("Tasks", SyncStatusStore.Service.TASKS, tasks),
                Triple("Notes", SyncStatusStore.Service.NOTES, emptyList()),
            )) appendLine("  " + syncHistoryLine(label, store.status(account, service), now,
                running = authorities.any { ContentResolver.isSyncActive(account, it) },
                waiting = authorities.any { ContentResolver.isSyncPending(account, it) },
                stops = SyncStops.read(context, service)))
        }

        /** Why Android ended the app's last processes. The system's free-text description is left out. */
        private fun processExits(context: Context, now: Long): String {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return ""
            val exits = context.getSystemService(ActivityManager::class.java)
                .getHistoricalProcessExitReasons(context.packageName, 0, MAX_PROCESS_EXITS)
            if (exits.isEmpty()) return ""
            return exits.joinToString("\n", "RECENT APP STOPS\n", "\n\n") {
                "${age(it.timestamp, now)}: ${exitReason(it.reason)} (status ${it.status}, importance ${it.importance})"
            }
        }

        private fun syncStatus(settings: AccountSettings, authority: String): String {
            val interval = settings.getSyncInterval(authority)
            return if (interval != null)
                if (interval == AccountSettings.SYNC_INTERVAL_MANUALLY) "manually" else (interval / 60).toString() + " min"
            else
                "—"
        }
    }

    companion object {
        val KEY_THROWABLE = "throwable"
        val KEY_LOGS = "logs"
        val KEY_PHASE = "phase"
        val KEY_SYNC_AUTHORITY = "syncAuthority"
        const val KEY_ERROR_AT = "errorAt"
        internal const val KEY_WEB_RECOVERY = "webRecovery"

        private const val KEY_SHOW_COPY = "showCopy"
        internal fun newWebSettingsIntent(context: Context) = newIntent(context).putExtra(KEY_SHOW_COPY, true)

        val KEY_SCHEDULING_ONLY = "schedulingOnly"

        fun newSchedulingIntent(context: Context?): Intent =
                Intent(context, DebugInfoActivity::class.java).putExtra(KEY_SCHEDULING_ONLY, true)

        fun newIntent(context: Context?): Intent = Intent(context, DebugInfoActivity::class.java)
    }

}

internal fun synchronizationInfo(phase: String?, authority: String?, addressBooksAuthority: String): String = buildString {
    if (phase == null && authority == null)
        return@buildString

    appendLine("SYNCHRONIZATION INFO")
    if (phase != null)
        appendLine("Synchronization phase: $phase")
    if (authority != null) {
        val label = when (authority) {
            addressBooksAuthority, ContactsContract.AUTHORITY -> "Contacts"
            CalendarContract.AUTHORITY -> "Calendar"
            ProviderName.TasksOrg.authority -> "Tasks (Tasks.org)"
            ProviderName.OpenTasks.authority -> "Tasks (OpenTasks)"
            else -> "Other"
        }
        appendLine("Sync type: $label")
    }
}

private fun yesNo(value: Boolean) = if (value) "yes" else "no"

/** [at] relative to [now]: no clock time or time zone, which could hint at where the user is. */
internal fun age(at: Long, now: Long): String {
    val minutes = (now - at) / 60_000
    return when {
        at > now -> "in the future (device clock changed)"
        minutes < 1 -> "less than a minute ago"
        minutes < 120 -> "$minutes min ago"
        minutes < 48 * 60 -> "${minutes / 60} h ago"
        else -> "${minutes / (24 * 60)} days ago"
    }
}

internal fun syncHistoryLine(label: String, status: SyncStatusStore.Status, now: Long, running: Boolean, waiting: Boolean,
    stops: SyncStops.Stops? = null): String =
    listOfNotNull(
        "$label: last success ${status.lastSuccessAt?.let { age(it, now) } ?: "never"}",
        status.lastFailureAt?.let { "last failure ${age(it, now)} (${status.lastFailureCategory ?: "no category"})" },
        stops?.let { "stopped early ${it.count}x (all accounts), last ${age(it.lastAt, now)}" },
        // An attempt that began and never ended: running now, or the app was closed while it ran.
        status.attemptStartedAt?.let { "unfinished attempt started ${age(it, now)}" },
        if (status.structuralStorageFailure) "status record damaged" else null,
        if (running) "running now" else null,
        if (waiting) "waiting to start" else null,
    ).joinToString()

internal fun standbyBucket(bucket: Int): String = when (bucket) {
    5 -> "exempted" // UsageStatsManager.STANDBY_BUCKET_EXEMPTED is not in the public SDK
    UsageStatsManager.STANDBY_BUCKET_ACTIVE -> "active"
    UsageStatsManager.STANDBY_BUCKET_WORKING_SET -> "working set"
    UsageStatsManager.STANDBY_BUCKET_FREQUENT -> "frequent"
    UsageStatsManager.STANDBY_BUCKET_RARE -> "rare"
    45 -> "restricted" // UsageStatsManager.STANDBY_BUCKET_RESTRICTED, API 30
    else -> "other ($bucket)"
}

/** Names for ApplicationExitInfo.REASON_*; a newer reason keeps its number. */
internal fun exitReason(reason: Int): String = when (reason) {
    1 -> "exited itself"
    2 -> "signaled"
    3 -> "low memory"
    4 -> "crash"
    5 -> "native crash"
    6 -> "not responding"
    7 -> "initialization failure"
    8 -> "permission change"
    9 -> "excessive resource usage"
    10 -> "user requested"
    11 -> "user stopped"
    12 -> "dependency died"
    13 -> "other"
    14 -> "freezer"
    15 -> "package state change"
    16 -> "package updated"
    else -> "reason $reason"
}

private const val MAX_PROCESS_EXITS = 5
private const val MAX_EXCEPTION_FRAMES = 40

/** Use class names and frames because exception messages can contain account or server details. */
internal fun exceptionDetails(throwable: Throwable): String = buildString {
    val seen = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Throwable, Boolean>())
    var current: Throwable? = throwable
    while (current != null && seen.add(current)) {
        if (current !== throwable)
            append("\nCaused by: ")
        append(current.javaClass.name)
        val frames = current.stackTrace
        for (frame in frames.take(MAX_EXCEPTION_FRAMES))
            append("\n  at ").append(frame)
        if (frames.size > MAX_EXCEPTION_FRAMES)
            append("\n  ... ").append(frames.size - MAX_EXCEPTION_FRAMES).append(" more")
        current = current.cause
    }
}
