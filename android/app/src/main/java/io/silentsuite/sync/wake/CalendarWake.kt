/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract
import at.bitfire.ical4android.AndroidCalendar
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.internal.MessagingReceiverImpl
import org.unifiedpush.android.connector.internal.RaiseToForegroundService
import java.io.File
import java.util.concurrent.Executors

/**
 * Opt-in faster calendar sync for self-hosted servers. The server sends an empty signal through the
 * user's ntfy app; the phone then asks Android for one ordinary automatic calendar sync.
 */
internal object CalendarWake {
    private const val NTFY = "io.heckel.ntfy"

    /** Lets a runtime test answer as ntfy. */
    @Volatile
    internal var pushAppForTesting: String? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    /** All connector calls and push callbacks, in order: register and unregister must not overlap. */
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "calendar-wake").apply { isDaemon = true } }

    @Volatile private var shared: CalendarWakeStore? = null

    fun store(context: Context): CalendarWakeStore = shared ?: synchronized(this) {
        shared ?: CalendarWakeStore(CalendarWakePreferences(context)).also { shared = it }
    }

    fun onWorker(what: String, action: () -> Unit) {
        worker.execute {
            // The class only: a message could quote a push address.
            runCatching(action).onFailure { Logger.log.warning("Calendar wake $what failed: ${it.javaClass.simpleName}") }
        }
    }

    /** Whether Android may run this account's calendar sync by itself now. Does not look at the wake record. */
    fun allows(context: Context, account: Account, creationId: String): Boolean {
        val state = SystemSyncPolicy(context).read(account, creationId) ?: return false
        return state.readable && state.interval > 0 &&
            state.types.getValue(SystemSyncPolicy.Type.CALENDAR).automatic &&
            AccountSettings.setupState(AccountManager.get(context), account, false) == PostLoginSetupState.COMPLETE
    }

    fun selfHosted(context: Context, account: Account): Boolean =
        AccountManager.get(context).getUserData(account, AccountSettings.KEY_URI)?.let { !HostedPlan.hosted(it) } == true

    private fun pushApp() = pushAppForTesting ?: NTFY

    fun pushAppInstalled(context: Context): Boolean = try {
        context.packageManager.getApplicationInfo(pushApp(), 0).enabled
    } catch (_: PackageManager.NameNotFoundException) {
        false
    }

    fun account(context: Context, identity: ExactAccountIdentity): Account? = ExactAccountRouting.validate(
        Account(identity.name, identity.type), identity.creationId, App.accountType, AccountManager.get(context))

    /** Consent is saved first; everything after it can be repeated. Does provider work, so not on the main thread. */
    fun turnOn(context: Context, account: Account, creationId: String, origin: String): Boolean {
        val app = context.applicationContext
        if (!selfHosted(app, account) || !allows(app, account, creationId)) return false
        val enrollment = store(app).begin(ExactAccountIdentity(account.type, account.name, creationId), origin,
            syncedCalendars(app, account)) ?: return false
        onWorker("registration") { register(app, enrollment.instance) }
        // An earlier registration may still need removing, whether or not the push app answers.
        CalendarWakeJob.schedule(app)
        return true
    }

    /**
     * One local write; no network, permission or push app is needed. Every later wake is then ignored. False
     * when it could not be saved: signals are stopped all the same, but it must be turned off again.
     */
    fun turnOff(context: Context, creationId: String): Boolean {
        val app = context.applicationContext
        val off = store(app).turnOff(creationId) ?: return true
        off.instance?.let { instance -> onWorker("removal") { removeRegistration(app, instance) } }
        CalendarWakeJob.schedule(app)
        return off.saved
    }

    /** On the worker. Safe to repeat: the push app keeps one address per instance. */
    fun register(context: Context, instance: String) {
        if (!store(context).knows(instance)) return
        applyComponentState(context)
        UnifiedPush.saveDistributor(context, pushApp())
        UnifiedPush.register(context, instance)
    }

    /** On the worker. */
    fun removeRegistration(context: Context, instance: String) {
        UnifiedPush.unregister(context, instance)
        applyComponentState(context)
    }

    /** The connector's exported parts can be reached only while someone has opted in. */
    fun applyComponentState(context: Context) {
        val enabled = store(context).anyEnabled()
        for (type in listOf(MessagingReceiverImpl::class.java, RaiseToForegroundService::class.java)) {
            val component = ComponentName(context, type)
            val current = context.packageManager.getComponentEnabledSetting(component)
            // Off in the manifest, so an untouched component is already disabled.
            if (!enabled && current == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT) continue
            val wanted = if (enabled) PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
            if (current != wanted)
                context.packageManager.setComponentEnabledSetting(component, wanted, PackageManager.DONT_KILL_APP)
        }
    }

    /** Calendars Android syncs, whether or not a calendar app shows them. */
    internal fun syncedCalendars(context: Context, account: Account): List<String> = runCatching {
        context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY)?.use { provider ->
            AndroidCalendar.find(account, provider, LocalCalendar.Factory,
                CalendarContract.Calendars.SYNC_EVENTS + "!=0", null).filter { !it.hosted }.mapNotNull { it.name }
        }
    }.getOrNull().orEmpty()

    /** End of a calendar sync, with the exact calendars it used. Never fails that sync. */
    fun afterCalendarSync(context: Context, account: Account, creationId: String, calendars: List<String>) {
        runCatching {
            val store = store(context)
            val record = store.get(creationId) ?: return
            val enrollment = record.enrollment
            if (enrollment == null) {
                if (record.cleanupUntil != null) CalendarWakeJob.schedule(context)
                return
            }
            // Without the push app the registration is left to expire.
            if (!allows(context, account, creationId) || !pushAppInstalled(context)) return
            // Once a day also repairs a push app that was reinstalled and forgot this phone.
            if (enrollment.endpoint == null || store.stale(enrollment))
                onWorker("registration") { register(context.applicationContext, enrollment.instance) }
            if (store.calendarsSynced(creationId, calendars)) CalendarWakeJob.schedule(context)
        }.onFailure { Logger.log.warning("Could not record synced calendars: ${it.javaClass.simpleName}") }
    }

    /** App start and account removal: drops gone accounts and continues what a killed process left. */
    fun sweep(context: Context) {
        val app = context.applicationContext
        if (!File(app.dataDir, "shared_prefs/${CalendarWakePreferences.FILE}.xml").exists()) return
        onWorker("check") {
            val store = store(app)
            for (record in store.records()) {
                val account = account(app, record.account)
                if (account == null) {
                    // The server deletes the registration with the session.
                    store.remove(record.account.creationId)
                    record.enrollment?.let { removeRegistration(app, it.instance) }
                } else if (record.enrollment != null && record.enrollment.endpoint == null) {
                    register(app, record.enrollment.instance)
                }
            }
            applyComponentState(app)
            if (store.records().any { it.cleanupUntil != null || it.phase == WakePhase.ENROLLING }) CalendarWakeJob.schedule(app)
        }
    }

    fun view(context: Context, account: Account, creationId: String): WakeView {
        val record = store(context).get(creationId)
        return wakeView(record, selfHosted(context, account), allows(context, account, creationId),
            pushAppInstalled(context), System.currentTimeMillis(), store(context).offUnsaved(creationId))
    }
}

internal enum class WakeStatus {
    OFF, NOT_SAVED, SETTING_UP, ON, PAUSED, INSTALL_PUSH_APP, WRONG_PUSH_SERVER, NO_ANSWER, UNREACHABLE, NOT_AVAILABLE
}

internal data class WakeView(
    val status: WakeStatus, val on: Boolean, val enabled: Boolean, val visible: Boolean,
    val origin: String, val recheckIn: Long?,
)

private const val ANSWER_WAIT_MS = 30_000L

/** The switch can always be turned off. Only turning it on depends on the sync settings. */
internal fun wakeView(
    record: WakeRecord?, selfHosted: Boolean, allowed: Boolean, installed: Boolean, now: Long, offUnsaved: Boolean = false,
): WakeView {
    // Still on for the next app process, so it is shown as on and can be turned off again.
    if (offUnsaved) return WakeView(WakeStatus.NOT_SAVED, true, true, true, record?.origin.orEmpty(), null)
    val enrollment = record?.enrollment
    val waited = enrollment?.let { now - it.startedAt } ?: 0L
    val waiting = enrollment != null && enrollment.endpoint == null && record?.problem == null && waited in 0 until ANSWER_WAIT_MS
    val status = when {
        enrollment != null && !allowed -> WakeStatus.PAUSED
        enrollment != null && !installed -> WakeStatus.INSTALL_PUSH_APP
        record?.problem == WakeProblem.NO_ANSWER -> WakeStatus.NO_ANSWER
        record?.problem == WakeProblem.WRONG_PUSH_SERVER -> WakeStatus.WRONG_PUSH_SERVER
        record?.problem == WakeProblem.UNREACHABLE -> WakeStatus.UNREACHABLE
        record?.problem == WakeProblem.NOT_AVAILABLE -> WakeStatus.NOT_AVAILABLE
        enrollment == null -> WakeStatus.OFF
        record?.phase == WakePhase.ACTIVE -> WakeStatus.ON
        enrollment.endpoint == null && !waiting -> WakeStatus.NO_ANSWER
        else -> WakeStatus.SETTING_UP
    }
    val on = enrollment != null
    return WakeView(status, on, on || allowed, on || selfHosted, record?.origin.orEmpty(),
        if (waiting) ANSWER_WAIT_MS - waited else null)
}
