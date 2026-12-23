/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Error
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.InputStream
import java.io.SequenceInputStream
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * One listener for one internal WebView. An Android-issued marker in the actual main-frame
 * HTML response ties commit callbacks to an asset response, even when two loads use the same URL.
 */
internal class WebSettingsChannel(
    private val view: WebView,
    private val bundle: WebAppBundle,
    private val row: ExactAccountIdentity,
    private val currentRow: () -> Boolean,
    private val actions: WebSettingsActions,
    /** The first-open choice: admits only [SETUP_PATH] and only [Operation.saveSetupModes]. */
    private val setup: Boolean = false,
    private val upgradeSession: ((Boolean) -> Unit)? = null,
) {
    private val protectedPaths = if (setup) setOf(SETUP_PATH) else appPaths

    private data class Proof(val load: Long, val path: String, val marker: String)

    // Resource interception is on a background thread. Invalidate admission as soon as a
    // main-frame load reaches it, without waiting for the UI-thread navigation callback.
    private val loads = AtomicLong()
    private val served = AtomicReference<Proof?>()
    private var navigation = 0L
    private var routeRevision = 0L
    private var routePath: String? = null
    private var committed: Proof? = null
    private var resumed = false
    private var closed = false
    private var contactsWriterObserver: Job? = null
    private var adoptedLoad = -1L

    fun register(scope: CoroutineScope) {
        WebViewCompat.addWebMessageListener(view, WebSettingsProtocol.BRIDGE, setOf(bundle.originUrl)) {
                sender, message, origin, mainFrame, reply ->
            if (sender === view && mainFrame && exactOrigin(origin) && message.type == WebMessageCompat.TYPE_STRING)
                receive(message.data, reply)
        }
        contactsWriterObserver = scope.launch {
            SystemSyncPolicy.contactsWriterChanges.drop(1).collect {
                if (path(view.url) == "/settings/experimental/") refresh()
            }
        }
    }

    /** Called for every main-frame request before the request policy decides its disposition. */
    fun startMainRequest(): Long {
        actions.invalidateReminders()
        return loads.incrementAndGet()
    }

    /** Called only after opening a manifest-selected HTML asset successfully. */
    fun markAssetResponse(load: Long, path: String, stream: InputStream): InputStream {
        if (path !in documentPaths || path == bundle.notFoundPath) return stream
        val proof = Proof(load, path, "android-settings-${UUID.randomUUID()}")
        served.updateAndGet { previous -> if (previous == null || previous.load < load) proof else previous }
        // A leading HTML comment preserves the doctype and leaves all hashed scripts unchanged.
        return SequenceInputStream("<!--${proof.marker}-->".byteInputStream(), stream)
    }

    fun navigationStarted() {
        actions.invalidateReminders()
        navigation++
        committed = null
        actions.invalidateNotesAttempt()
        actions.dismissConfirmation()
    }

    fun locationChanged(url: String) {
        val path = path(url)
        if (routePath == path) return
        val hadPath = routePath != null
        if (routePath == "/settings/android/") actions.leaveAndroidSettings()
        routePath = path
        if (hadPath) {
            actions.invalidateReminders()
            routeRevision++
            actions.invalidateNotesAttempt()
            actions.dismissConfirmation()
        }
    }

    fun navigationRefused() {
        navigationStarted()
        loads.incrementAndGet()
        served.set(null)
    }

    fun pageCommitted(url: String) {
        proofFor(url)?.let(::verifyDocument)
    }

    fun pageFinished(url: String) {
        val proof = proofFor(url) ?: return
        val expectedNavigation = navigation
        // Some WebViews miss the earlier visible-commit callback on a fast local load.
        // Wait for this finished main-frame document to be ready to draw.
        view.postVisualStateCallback(proof.load, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (navigation == expectedNavigation) verifyDocument(proof)
            }
        })
    }

    private fun proofFor(url: String): Proof? {
        if (closed) return null
        val callbackPath = path(url) ?: return null
        return served.get()?.takeIf {
            it.load == loads.get() &&
                (callbackPath == it.path || (it.path == bundle.startPath && callbackPath in protectedPaths))
        }
    }

    private fun verifyDocument(proof: Proof) {
        if (closed || served.get() !== proof || proof.load != loads.get()) return
        val expectedNavigation = navigation
        // The script confirms that the current document contains the marker from this response.
        // Unlike a URL-only check, an error page or network document at the same path cannot pass.
        view.evaluateJavascript(
            "(Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('android-settings-')) || {}).data"
        ) { result ->
            if (!closed && result == JSONObject.quote(proof.marker) && navigation == expectedNavigation &&
                proof.load == loads.get() && isShippedPage(view.url, documentPaths) && currentRow() &&
                served.compareAndSet(proof, null)) {
                committed = proof
                refresh()
            }
        }
    }

    fun resume() {
        resumed = true
        actions.resume()
        refresh()
        // Sync first, chosen on the native sign-out question: the page syncs and asks again.
        val document = committed ?: return
        if (admitted(document) && DeviceSignOut.takeSyncFirst(row, actions.profileName))
            view.evaluateJavascript("window.dispatchEvent(new Event('devicesignoutsync'))", null)
    }

    fun pause() {
        actions.invalidateReminders()
        resumed = false
        actions.invalidateNotesAttempt()
        actions.dismissConfirmation()
    }

    fun close() {
        closed = true
        contactsWriterObserver?.cancel()
        navigationRefused()
        runCatching { WebViewCompat.removeWebMessageListener(view, WebSettingsProtocol.BRIDGE) }
    }

    fun systemSyncChanged() {
        val document = committed ?: return
        if (admitted(document))
            view.evaluateJavascript("window.dispatchEvent(new Event('systemsyncchange'))", null)
    }

    private fun refresh() {
        val document = committed ?: return
        // The start page too: its one session adoption is refused until the document is verified and the
        // Activity resumed (for example after the notification permission prompt), so it asks again on focus.
        if (admitted(document) || (!closed && resumed && loads.get() == document.load &&
                path(view.url) == bundle.startPath && isShippedPage(view.url, documentPaths) && currentRow()))
            view.evaluateJavascript("window.dispatchEvent(new Event('focus'))", null)
    }

    private fun receive(raw: String?, reply: JavaScriptReplyProxy) {
        if (closed) return
        val (id, request) = raw?.let(WebSettingsProtocol::decode) ?: return
        val document = committed
        // Checked before every other path, including the reminder teardown below.
        if (setup) {
            if (request?.operation != Operation.saveSetupModes || document == null || !admitted(document) ||
                path(view.url) != SETUP_PATH) {
                send(reply, id, error = Error.UNAVAILABLE)
                return
            }
            // A saved choice ends the pending setup, so admission is false by the time the reply is
            // ready. Answer the same verified document anyway; Android then closes the page.
            actions.run(row, request, false, { admitted(document) }) { result, error ->
                if (!closed && committed === document && loads.get() == document.load) send(reply, id, result, error)
            }
            return
        }
        // A logout message can reach Android just after the client switched back to login.
        // This path can only destroy the sending profile's schedule, never publish or read it.
        if (request?.operation == Operation.revokeReminders && document != null &&
            loads.get() == document.load && isShippedPage(view.url, documentPaths) && currentRow()) {
            actions.revokeReminders(row)
            send(reply, id)
            return
        }
        // An empty web home asks once per verified sign-in document for the account's own session.
        // See SharedSessionRows.allowsAdopt; this never replaces a session the page holds.
        if (request?.operation == Operation.adoptSession) {
            val load = document?.load
            val session = if (load != null && resumed && loads.get() == load && adoptedLoad != load &&
                path(view.url) == bundle.startPath && isShippedPage(view.url, documentPaths) && currentRow())
                if (upgradeSession != null) {
                    // Login only asks after startup restore found no remembered session.
                    upgradeSession.invoke(false)
                    null
                } else actions.adoptSession(row)
            else null
            if (session == null || load == null) return send(reply, id, error = Error.UNAVAILABLE)
            adoptedLoad = load
            send(reply, id, JSONObject().put("session", session))
            return
        }
        val route = path(view.url)
        if (document != null && loads.get() == document.load && isShippedPage(view.url, protectedPaths) && !currentRow()) {
            send(reply, id, error = Error.STALE)
            return
        }
        if (document == null || route == null || !admitted(document)) {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        val settings = route in settingsPaths
        if (request == null) {
            send(reply, id, error = if (settings) Error.INVALID else Error.UNAVAILABLE)
            return
        }
        if (!request.allowedOn(route, settings)) {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        // A permission confirmation must not survive a change of tab, mode or account.
        val systemType = request.systemTypeOn(settings)
        val androidSettings = route == "/settings/android/"
        val pinned = systemType != null || request.operation.transfer || request.operation.syncRepair ||
            request.operation == Operation.beginNotesHandoff || request.operation == Operation.openIntegrationPermissions ||
            request.operation == Operation.readAccountSettings
        val revision = routeRevision
        fun sameRoute() = admitted(document) &&
            (!pinned || (route == path(view.url) && revision == routeRevision)) &&
            (!settings || path(view.url) in settingsPaths)
        fun sameMode() = (systemType == null || actions.systemOnly(row, systemType)) &&
            (!request.operation.syncRepair || actions.repairsEnabled(row))
        actions.run(row, request, androidSettings, { sameRoute() && sameMode() }) { result, error ->
            if (sameRoute()) {
                if (sameMode()) {
                    // A shipped URL alone does not establish that the account restored.
                    if (error == null && request.operation == Operation.readPresentation && request.args["restored"] == true)
                        upgradeSession?.invoke(true)
                    send(reply, id, result, error)
                }
                else send(reply, id, error = Error.UNAVAILABLE)
            }
        }
    }

    fun onAppPage(): Boolean = committed?.let(::admitted) == true

    private fun admitted(document: Proof): Boolean {
        if (closed || !resumed || committed !== document || loads.get() != document.load) return false
        return isShippedPage(view.url, protectedPaths) && currentRow()
    }

    private fun isShippedPage(url: String?, paths: Set<String>): Boolean {
        val path = path(url) ?: return false
        return path in paths && bundle.file(path)?.contentType == "text/html"
    }

    private fun exactOrigin(uri: Uri): Boolean =
        WebAppRequestPolicy.Origin.of(uri.toString()) == bundle.origin

    private fun path(url: String?): String? {
        if (url == null || WebAppRequestPolicy.Origin.of(url) != bundle.origin) return null
        return runCatching { URI(url).rawPath }.getOrNull()
    }

    private fun send(reply: JavaScriptReplyProxy, id: String, result: JSONObject? = null, error: Error? = null) {
        val response = WebSettingsProtocol.reply(id, result, error) ?: return
        // The frame can disappear between admission and posting the reply.
        if (BuildConfig.DEBUG) replyObserverForTesting?.invoke(id)
        runCatching { reply.postMessage(response) }
    }

    // Login swaps to an app route in the same document. Its verified HTML can establish
    // provenance, while admitted() still requires a protected live route for every command.
    private val documentPaths = if (setup) protectedPaths else protectedPaths + bundle.startPath

    companion object {
        @Volatile
        internal var replyObserverForTesting: ((String) -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        private val settingsPaths = setOf("/settings/", "/settings/account/", "/settings/security/",
            "/settings/sharing/", "/settings/experimental/", "/settings/android/")
        private val appPaths = settingsPaths + setOf("/calendar/", "/tasks/", "/contacts/", "/notes/")
        const val SETUP_PATH = "/setup/"
    }
}
