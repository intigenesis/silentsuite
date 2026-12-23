/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentProviderOperation
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import at.bitfire.ical4android.AndroidCalendar
import at.bitfire.ical4android.Event
import com.etebase.client.FetchOptions
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.SessionRenewal
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.clearPendingUploads
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.syncadapter.SchedulingControlHttp
import io.silentsuite.sync.syncadapter.SessionTokenCapture
import io.silentsuite.sync.syncadapter.StaleSyncRunException
import io.silentsuite.sync.syncadapter.SyncManager.ProviderOutcome
import io.silentsuite.sync.syncadapter.SyncRunGuard
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.ContextualPermissionPlan
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.io.StringReader
import java.time.Instant
import java.util.UUID

/** The system calendar adapter is the only publisher of these device rows. */
internal object HostedCalendarSync {
    private const val KEY = "connected_calendars_v1"

    private fun choice(manager: AccountManager, account: Account, generation: String): String? =
        manager.getUserData(account, KEY)?.takeIf { generation.isNotBlank() && it.startsWith("$generation:") &&
            it.removePrefix("$generation:").matches(Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) }

    fun enabled(manager: AccountManager, account: Account, generation: String) =
        choice(manager, account, generation) != null

    fun setEnabled(manager: AccountManager, account: Account, generation: String, enabled: Boolean): Boolean =
        synchronized(AccountCreationRegistry.ROW_LOCK) {
            fun current() = ExactAccountRouting.validate(account, generation, App.accountType, manager) != null
            // A new opt-in must not revive an in-flight response from a previous opt-in.
            val value = if (enabled) "$generation:${UUID.randomUUID()}" else "off"
            current() && AccountSettings.writeVerified(manager, account, KEY, value) && current()
        }

    private fun permitted(context: Context) =
        ContextualPermissionPlan.CALENDAR.all { SystemSyncPolicy.hasRuntimePermission(context, it) }

    fun onPreferenceChanged(context: Context, account: Account, generation: String) {
        val manager = AccountManager.get(context)
        if (!enabled(manager, account, generation)) {
            val guard = SyncRunGuard(context, account, generation) { !enabled(manager, account, generation) }
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            guard.write(cache) { clearPendingUploads(cache.hostedDraftsDirectory) }
            if (!permitted(context)) return
            context.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)?.use { provider ->
                guard.write(EtebaseLocalCache.getInstance(context, account.name)) {
                    calendars(account, provider).forEach { it.delete() }
                }
            }
        } else if (permitted(context)) {
            val extras = Bundle()
            SystemSyncPolicy(context).dispatch(account, CalendarContract.AUTHORITY, extras, false) {
                ContentResolver.requestSync(account, CalendarContract.AUTHORITY, extras)
            }
        }
    }

    internal fun calendars(account: Account, provider: ContentProviderClient) =
        AndroidCalendar.find(account, provider, LocalCalendar.Factory,
            "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.CAL_SYNC3}=?",
            arrayOf(account.name, account.type, LocalCalendar.HOSTED_MARKER))

    fun sync(context: Context, account: Account, provider: ContentProviderClient, settings: AccountSettings,
             principal: HttpUrl): ProviderOutcome = try {
        run(context, account, provider, settings, principal)
    } catch (_: StaleSyncRunException) {
        ProviderOutcome.CANCELLED
    } catch (_: InterruptedException) {
        ProviderOutcome.CANCELLED
    } catch (_: Exception) {
        // Parser and network exceptions can contain private calendar text and addresses.
        ProviderOutcome.FAILURE
    }

    private fun run(context: Context, account: Account, provider: ContentProviderClient, settings: AccountSettings,
                    principal: HttpUrl): ProviderOutcome {
        val manager = AccountManager.get(context)
        val generation = manager.getUserData(account, AccountSettings.KEY_CREATION_ID) ?: return ProviderOutcome.SKIPPED
        if (manager.getUserData(account, KEY) == null) return ProviderOutcome.SKIPPED
        val preference = choice(manager, account, generation)
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        val guard = SyncRunGuard(context, account, generation) {
            !Thread.currentThread().isInterrupted && SystemSyncPolicy.runWanted() && permitted(context) &&
                choice(manager, account, generation) == preference
        }
        if (preference == null) {
            if (!permitted(context)) return ProviderOutcome.SKIPPED
            // A previous opt-out may have happened while calendar access was denied.
            guard.write(cache) {
                clearPendingUploads(cache.hostedDraftsDirectory)
                calendars(account, provider).forEach { it.delete() }
            }
            return ProviderOutcome.SKIPPED
        }
        val state = SystemSyncPolicy(context).read(account, generation) ?: return ProviderOutcome.SKIPPED
        if (!state.readable || !state.types.getValue(SystemSyncPolicy.Type.CALENDAR).manual)
            return ProviderOutcome.SKIPPED
        val origin = SchedulingControlHttp.origin(principal) ?: return ProviderOutcome.SKIPPED
        val session = settings.etebaseSession ?: return ProviderOutcome.SKIPPED
        val username = settings.username()
        val binding = UUID.nameUUIDFromBytes("$generation\u0000$origin\u0000$username".toByteArray())
        val current = SyncRunGuard(context, account, generation) {
            // A renewal keeps the row and generation; a sign-in replacement still stops the run.
            guard.mayWrite() && SessionRenewal.sameSession(session, settings.etebaseSession) && settings.uri?.toString()?.toHttpUrlOrNull() == principal &&
                settings.username() == username
        }
        HttpClient.Builder(context, settings, interactiveCertificates = false, networkLogging = false).build().use { http ->
            current.check()
            val capture = SessionTokenCapture()
            val sdk = EtebaseLocalCache.getEtebase(context,
                http.okHttpClient.newBuilder().addInterceptor(capture).build(), settings, session)
            // The SDK exposes no token getter. Use a bounded authenticated request even
            // for accounts with no native calendars and never persist the captured token.
            sdk.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            val api = HostedDavHttp(SessionRenewal.client(context, settings, http.okHttpClient, generation), origin,
                requireNotNull(capture.tokenFor(origin)))
            val drafts = HostedDrafts(cache.hostedDraftsDirectory, binding, sdk.collectionManager,
                cache.replicaDirectory(principal.toString(), generation)) { uid ->
                cache.collectionGet(sdk.collectionManager, uid).col
            }
            return HostedProjection(account, provider, binding, cache, current, api, drafts).run()
        }
    }
}

internal class HostedProjection(
    private val account: Account,
    private val provider: ContentProviderClient,
    private val binding: UUID,
    private val cache: EtebaseLocalCache,
    private val guard: SyncRunGuard,
    private val remote: HostedDavApi,
    private val drafts: HostedDrafts,
) {
    private val api = HostedDavApi { path, body ->
        guard.check()
        remote.post(path, body).also { guard.check() }
    }

    private fun boundCalendars(): List<LocalCalendar> {
        val all = HostedCalendarSync.calendars(account, provider)
        val (local, previous) = all.partition { it.name?.startsWith("hosted:$binding:") == true }
        guard.write(cache) {
            drafts.clearOtherBindings()
            previous.forEach { it.delete() }
        }
        return local
    }

    fun run(): ProviderOutcome {
        val local = boundCalendars()
        val listing = membership(local)
        var outcome = listing.outcome
        for ((name, source) in listing.active) {
            val existing = local.singleOrNull { it.name == name }
            try {
                project(name, existing, source, listing.retained)
            } catch (failure: StaleSyncRunException) {
                throw failure
            } catch (failure: HostedDavFailure) {
                if (failure.code == 409) {
                    // A pause, 401 or reauthorization can fence a snapshot after the listing.
                    // Enforce the new membership before leaving this sync cycle.
                    membership(boundCalendars())
                    guard.check()
                    return ProviderOutcome.FAILURE
                }
                outcome = ProviderOutcome.FAILURE
            } catch (_: Exception) {
                outcome = ProviderOutcome.FAILURE
            }
        }
        guard.check()
        return outcome
    }

    private data class Membership(val active: Map<String, HostedSource>, val retained: Set<String>, val outcome: ProviderOutcome)

    private fun calendarWrite(action: () -> Unit): Boolean = try {
        guard.write(cache, action)
        true
    } catch (failure: StaleSyncRunException) {
        throw failure
    } catch (_: Exception) {
        guard.check()
        false
    }

    private fun membership(local: List<LocalCalendar>): Membership {
        val response = try {
            api.post("sources", JSONObject())
        } catch (failure: HostedDavFailure) {
            if (failure.code == 401 || failure.code == 403) {
                for (calendar in local) calendarWrite { calendar.delete() }
                for (source in drafts.storedSources()) calendarWrite { drafts.clear(source) }
            }
            throw failure
        }
        val enabled = response.getBoolean("enabled")
        val sources = response.getJSONArray("sources")
        require(sources.length() <= 8)
        val suspended = mutableMapOf<String, JSONObject>()
        val active = mutableMapOf<String, HostedSource>()
        for (index in 0 until sources.length()) {
            val data = sources.getJSONObject(index)
            val state = data.getString("state")
            if (!data.isNull("validUntil") && !Instant.parse(data.getString("validUntil")).isAfter(Instant.now())) continue
            val name = "hosted:$binding:${data.hostedId("sourceId")}"
            if (state in setOf("paused", "initializing", "unauthorized", "unavailable") ||
                (!enabled && state in setOf("active", "uncertain"))) {
                suspended[name] = data
            } else if (enabled && state in setOf("active", "uncertain") && "read" in data.rights()) {
                require(active.put(name, HostedSource(data)) == null)
            }
        }
        var outcome = if (enabled) ProviderOutcome.SUCCESS else ProviderOutcome.SKIPPED
        val retained = (active.keys + suspended.keys).map { it.substringAfterLast(':') }.toSet()
        for (source in drafts.storedSources()) {
            if (source !in retained && !calendarWrite { drafts.clear(source) }) outcome = ProviderOutcome.FAILURE
        }
        for (calendar in local) {
            val name = calendar.name.orEmpty()
            val completed = calendarWrite {
                val opaque = suspended[name]
                if (opaque == null && name !in active) {
                    calendar.delete()
                    return@calendarWrite
                }
                val (stamp, phase) = requireNotNull(provider.query(calendar.calendarSyncURI(),
                    arrayOf(Calendars.CAL_SYNC1, Calendars.CAL_SYNC6), null, null, null)).use {
                    check(it.moveToFirst())
                    it.getString(0) to it.getString(1)
                }
                val state = opaque?.getString("state")
                // A redacted disabled listing can retain the readable snapshot only in its original grant.
                val sameGrantOutage = !enabled && state in setOf("active", "uncertain") && phase == null &&
                    stamp?.substringBefore(':') == opaque?.getLong("epoch")?.toString()
                if (sameGrantOutage) {
                    val label = calendar.displayName.orEmpty().substringBeforeLast(" (CalDAV")
                    calendar.update(ContentValues().apply {
                        put(Calendars.CALENDAR_DISPLAY_NAME, "$label (CalDAV, unavailable)")
                        put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
                    })
                } else if (opaque != null || phase == "suspending") {
                    drafts.withdraw(calendar, name.substringAfterLast(':'), stamp, state ?: "initializing", retained)
                }
            }
            if (!completed) {
                // In particular, never project a calendar whose interrupted withdrawal failed again.
                active.remove(name)
                outcome = ProviderOutcome.FAILURE
            }
        }
        return Membership(active, retained, outcome)
    }

    private fun project(name: String, existing: LocalCalendar?, source: HostedSource, retained: Set<String>) {
        val writable = !source.stale && source.rights.any { it in setOf("create", "update", "delete") }
        val stamp = "${source.epoch}:${source.revision}"
        var previousStamp: String? = null
        if (existing != null) {
            val columns = arrayOf(Calendars.SYNC_EVENTS, Calendars.CAL_SYNC1)
            requireNotNull(provider.query(existing.calendarSyncURI(), columns, null, null, null)).use {
                check(it.moveToFirst())
                if (it.getInt(0) == 0) return
                previousStamp = it.getString(1)
                if (source.stale && previousStamp?.endsWith(":suspended") == true) return
            }
        }
        fun dirtyRows(calendar: LocalCalendar): List<LocalEvent> {
            val ids = mutableSetOf<Long>()
            val deletedExceptions = mutableSetOf<Long>()
            requireNotNull(provider.query(calendar.eventsSyncURI(), arrayOf(Events._ID, Events.ORIGINAL_ID, Events.DIRTY),
                "${Events.CALENDAR_ID}=? AND (${Events.DIRTY}!=0 OR ${Events.DELETED}!=0 OR ${Events.SYNC_DATA5} IS NOT NULL)",
                arrayOf(calendar.id.toString()), null)).use {
                while (it.moveToNext()) {
                    if (it.isNull(1)) ids.add(it.getLong(0))
                    else if (it.getInt(2) != 0) ids.add(it.getLong(1))
                    else deletedExceptions.add(it.getLong(1))
                }
            }
            if (ids.isEmpty() && deletedExceptions.isEmpty()) return emptyList()
            return calendar.linkedMasters().filter {
                it.id in ids || (it.id in deletedExceptions && it.hostedBase?.startsWith("held:") != true)
            }
        }
        val previousGrant = existing != null && previousStamp?.substringBefore(':') != source.epoch.toString()
        // Close the old grant before enumerating edits, even if it appeared clean.
        if (existing != null && (!writable || previousGrant)) guard.write(cache) {
            existing.update(ContentValues().apply {
                put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
            })
        }
        var dirty = existing?.let { dirtyRows(it) }.orEmpty()
        // The device may miss pause and resume entirely. Protect edits to the old
        // provider snapshot even when the first listing we see is already active.
        if (previousGrant && existing != null && (source.stale || dirty.any { it.fileName != null })) {
            guard.write(cache) { drafts.withdraw(existing, source.id, previousStamp, "initializing", retained) }
            if (source.stale) return
            dirty = emptyList()
        }
        val recoveringDrafts = drafts.hasDrafts(source.id)
        val receipts = if (recoveringDrafts && !source.stale) drafts.receipts(source, api) else emptyMap()
        val changed = previousStamp != stamp || dirty.isNotEmpty() || recoveringDrafts
        val snapshot = try {
            if (changed) source.snapshot(api) else emptyMap()
        } catch (failure: HostedDavFailure) {
            // A missing operation receipt is not evidence that the source has gone away.
            if (failure.code in setOf(401, 403, 404)) guard.write(cache) { drafts.clear(source.id); existing?.delete() }
            throw failure
        }
        fun checkExpiry() {
            if (source.expired()) {
                guard.write(cache) {
                    drafts.clear(source.id)
                    HostedCalendarSync.calendars(account, provider).singleOrNull { it.name == name }?.delete()
                }
                throw HostedDavFailure(403)
            }
        }
        checkExpiry()
        if (changed) {
            // Validate every incoming series before changing any provider row.
            snapshot.values.forEach { Event.eventsFromReader(StringReader(it.ics)).single() }
        }
        val calendar = existing ?: run {
            guard.write(cache) {
                AndroidCalendar.create(account, provider, ContentValues().apply {
                    put(Calendars.NAME, name)
                    put(Calendars.OWNER_ACCOUNT, account.name)
                    put(Calendars.CALENDAR_DISPLAY_NAME, "CalDAV")
                    put(Calendars.CALENDAR_COLOR, LocalCalendar.defaultColor)
                    put(Calendars.CAL_SYNC3, LocalCalendar.HOSTED_MARKER)
                    put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
                    put(Calendars.VISIBLE, 1)
                    put(Calendars.SYNC_EVENTS, 1)
                    put(Calendars.IS_PRIMARY, 0)
                    put(Calendars.CAN_ORGANIZER_RESPOND, 0)
                })
            }
            HostedCalendarSync.calendars(account, provider).single { it.name == name }
        }
        val edits = HostedEdits(calendar, source, api, guard, cache)
        var status = if (source.stale) "stale" else ""
        val reserved = mutableSetOf<String>()
        if (!source.stale) {
            for (row in dirty) {
                val outcome = edits.reconcile(row, snapshot, reserved, previousGrant)
                if (outcome != null) status = outcome
                if (outcome == "stale") break
            }
        }
        if (changed) {
            for (row in calendar.linkedMasters()) {
                val draftTarget = row.hostedDraftTarget
                if (draftTarget != null && snapshot[draftTarget]?.rights?.contains("read") != true) {
                    guard.write(cache) { row.delete() }
                    continue
                }
                val id = row.fileName ?: continue
                if (row.hostedProposal == null && id !in snapshot && !calendar.hasPendingUpload(requireNotNull(row.id)))
                    guard.write(cache) { calendar.replaceLinkedIfClean(row, null) }
            }
            for ((id, item) in snapshot) {
                if (id in reserved) continue
                val old = calendar.findByFilename(id)
                if (old != null && (old.hostedProposal != null || old.eTag == item.version || calendar.hasPendingUpload(requireNotNull(old.id)))) continue
                val event = Event.eventsFromReader(StringReader(item.ics)).single()
                guard.write(cache) {
                    calendar.replaceLinkedIfClean(old, LocalEvent(calendar, event, id, item.version))
                    edits.rememberProjection(id)
                }
            }
        }
        if (recoveringDrafts && !source.stale) {
            drafts.restore(calendar, source, snapshot, receipts) { write ->
                checkExpiry()
                guard.write(cache, write)
            }?.let { status = it }
        }
        if (status.isEmpty()) {
            val heldDraft = calendar.queryEvents(
                "${Events._SYNC_ID} IS NULL AND ${Events.SYNC_DATA4} LIKE 'held:%' AND ${Events.DELETED}=0",
                null).firstOrNull()
            heldDraft?.hostedBase?.let { status = it.removePrefix("held:").substringBefore(':') + ", saved on device" }
        }
        // Never stamp an unresolved edit with a newer authorization.
        val held = previousGrant && dirtyRows(calendar).isNotEmpty()
        val allowEdits = writable && !held && status != "stale"
        checkExpiry()
        guard.write(cache) {
            val values = ContentValues().apply {
                put(Calendars.CALENDAR_DISPLAY_NAME, source.label + " (CalDAV" + if (status.isEmpty()) ")" else ", $status)")
                put(Calendars.CALENDAR_ACCESS_LEVEL, if (allowEdits) Calendars.CAL_ACCESS_CONTRIBUTOR else Calendars.CAL_ACCESS_READ)
                if (!held) put(Calendars.CAL_SYNC1, stamp)
                putNull(Calendars.CAL_SYNC6)
            }
            if (previousGrant && !held) {
                // A device write arriving after the final scan must keep the old
                // stamp. Publish the fresh grant and verify the scan atomically.
                val unresolved = "${Events.DIRTY}!=0 OR ${Events.SYNC_DATA5} IS NOT NULL OR " +
                    "(${Events.DELETED}!=0 AND ${Events.ORIGINAL_ID} IS NULL)"
                provider.applyBatch(arrayListOf(
                    ContentProviderOperation.newAssertQuery(calendar.eventsSyncURI())
                        .withSelection("${Events.CALENDAR_ID}=? AND ($unresolved)", arrayOf(calendar.id.toString()))
                        .withExpectedCount(0).build(),
                    ContentProviderOperation.newUpdate(calendar.calendarSyncURI()).withValues(values).build()
                ))
            } else calendar.update(values)
        }
    }
}
