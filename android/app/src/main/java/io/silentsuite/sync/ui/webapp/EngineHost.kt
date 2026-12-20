/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.annotation.MainThread
import androidx.annotation.VisibleForTesting
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONObject
import java.io.File

/**
 * Runs the web app's sync code headless while no web activity exists: the background sync probe
 * (debug builds only, off by default). One run adopts the account's shared session through
 * [SyncProbeAdmission], reads once, reports counts to [SyncProbeLog] and is torn down.
 *
 * The run uses its own disposable WebView profile, so it can never read or write the web home's
 * storage, and its own message channel, which no visible page has. Main thread only.
 */
@MainThread
internal object EngineHost {
    const val PROBE_PATH = "/sync-probe/"
    const val CHANNEL = "silentsuiteProbe"
    private const val PROFILE_PREFIX = "webapp-probe-"

    private val main = Handler(Looper.getMainLooper())
    private val admission = SyncProbeAdmission({ SystemClock.elapsedRealtime() })
    private var runs = 0L
    /** Probe profiles WebView has loaded in this process: it cannot delete them before the process ends. */
    private val usedProfiles = HashSet<String>()
    private var webActivities = 0
    @VisibleForTesting internal var active: Run? = null
        private set
    /** Makes the next view fail after it is built, before its profile is set. */
    @VisibleForTesting @Volatile internal var webViewFailsForTesting = false
    @VisibleForTesting internal var viewsDestroyedForTesting = 0

    fun logFile(context: Context) = File(context.noBackupFilesDir, SyncProbeLog.FILE_NAME)

    /** A web activity exists from create to destroy; while one does, no probe runs. */
    fun webActivityCreated() {
        webActivities++
        active?.finish(SyncProbePolicy.HostCode.CANCELLED.code)
    }

    /** The system stopped the job; the log keeps a "cancelled" line. */
    fun cancelRun() { active?.finish(SyncProbePolicy.HostCode.CANCELLED.code) }

    fun webActivityDestroyed() { if (webActivities > 0) webActivities-- }

    /** The bundle paths a visible view may load: never the probe document. */
    fun visiblePaths(bundle: WebAppBundle): Set<String> = bundle.paths.filterNotTo(HashSet()) { it.startsWith(PROBE_PATH) }

    /** Sign-out or the switch going off: stop and leave no log behind. Any thread. */
    fun forget(context: Context) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { forget(context) }
            return
        }
        active?.finish(SyncProbePolicy.HostCode.CANCELLED.code, keepLog = false)
        admission.revoke()
        SyncProbeLog(logFile(context)).delete()
    }

    fun eligibleRows(context: Context): List<ExactAccountIdentity> = runCatching {
        val manager = AccountManager.get(context)
        manager.getAccountsByType(App.accountType).mapNotNull { account ->
            val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID) ?: return@mapNotNull null
            ExactAccountIdentity(account.type, account.name, creationId).takeIf { sharedRowSession(context, it) != null }
        }
    }.getOrDefault(emptyList())

    private fun rowCurrent(context: Context, row: ExactAccountIdentity) = runCatching {
        AccountManager.get(context).getUserData(Account(row.name, row.type), AccountSettings.KEY_CREATION_ID) == row.creationId
    }.getOrDefault(false)

    /** Starts one run when [SyncProbePolicy.start] allows it; [done] runs once when it ends. */
    fun start(context: Context, switchOn: Boolean, done: () -> Unit): SyncProbePolicy.Start {
        val app = context.applicationContext
        val rows = if (switchOn) eligibleRows(app) else emptyList()
        val decision = SyncProbePolicy.start(switchOn, webActivities, active != null, rows.size)
        if (decision != SyncProbePolicy.Start.RUN) return decision
        Run(app, rows.single(), ++runs, done).also { active = it }.begin()
        return decision
    }

    internal class Run(private val context: Context, val row: ExactAccountIdentity, private val number: Long, private val done: () -> Unit) {
        private val startedAt = System.currentTimeMillis()
        private val startedWall = SystemClock.elapsedRealtime()
        private val startedCpu = Process.getElapsedCpuTime()
        private val profile = PROFILE_PREFIX + SyncProbeLog.rowKey(row)
        private val binding = SyncProbeAdmission.Binding(profile, row, number)
        private val log = SyncProbeLog(logFile(context))
        @VisibleForTesting internal var view: WebView? = null
            private set
        @VisibleForTesting internal var adopted = false
            private set
        private var finished = false
        private val timeout = Runnable { finish(SyncProbePolicy.HostCode.TIMEOUT.code) }
        /** Removing or replacing the row ends the run at once, not only when it next reports or times out. */
        private val accounts = OnAccountsUpdateListener { if (!rowCurrent(context, row)) finish(SyncProbePolicy.HostCode.CANCELLED.code) }

        @SuppressLint("SetJavaScriptEnabled")
        fun begin() {
            main.postDelayed(timeout, SyncProbePolicy.HOST_TIMEOUT_MS)
            runCatching { AccountManager.get(context).addOnAccountsUpdatedListener(accounts, main, false, arrayOf(row.type)) }
            // Device tests serve their fixture bundle, as for the web home (debug builds only).
            val assets = (if (BuildConfig.DEBUG) WebAppActivity.assetsOverride else null) ?: context.assets
            val bundle = WebAppBundle.load(assets) ?: return finish(SyncProbePolicy.HostCode.NO_BUNDLE.code)
            // With the provider missing or disabled the first feature check throws an Error, so ask first.
            if (!WebCalendar.webViewProviderPresent(context) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
                return finish(SyncProbePolicy.HostCode.UNAVAILABLE.code)
            // Leftover probe profiles of earlier processes (this row's or a replaced row's) go first.
            sweepProfiles()
            val created = try {
                WebView(context).also {
                    // Kept before anything else can fail, so finish() destroys it on every path.
                    view = it
                    if (webViewFailsForTesting) throw IllegalStateException("test")
                    WebViewCompat.setProfile(it, profile)
                    usedProfiles += profile
                }
            } catch (_: RuntimeException) {
                // A missing, disabled or updating WebView package throws here.
                return finish(SyncProbePolicy.HostCode.UNAVAILABLE.code)
            }
            val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, bundle.paths)
            created.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
            }
            created.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    val url = request.url.toString()
                    // The probe document is the only page this view may show.
                    if (request.isForMainFrame && request.url.path != PROBE_PATH) return WebBundleResponses.blocked()
                    return when (val decision = policy.request(url, request.method, request.isForMainFrame)) {
                        is WebAppRequestPolicy.Request.Bundled -> WebBundleResponses.bundled(bundle, decision.path, 200, "OK")
                        WebAppRequestPolicy.Request.Network -> null
                        WebAppRequestPolicy.Request.NotFound -> WebBundleResponses.empty(404, "Not Found")
                        WebAppRequestPolicy.Request.MethodNotAllowed -> WebBundleResponses.empty(405, "Method Not Allowed")
                        WebAppRequestPolicy.Request.Blocked -> WebBundleResponses.blocked()
                    }
                }
                // Unhandled, a renderer the system killed (memory pressure) would end the whole app
                // process, skipping the job callback, profile wipe and log line. Only this run ends.
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (view === this@Run.view) finish(SyncProbePolicy.HostCode.RENDERER_GONE.code, rendererGone = true)
                    return true
                }
            }
            WebViewCompat.addWebMessageListener(created, CHANNEL, setOf(bundle.originUrl)) { source, message, origin, isMainFrame, reply ->
                if (finished || source !== view || !isMainFrame || Uri.parse(source.url ?: "").path != PROBE_PATH ||
                    WebAppRequestPolicy.Origin.of(origin.toString()) != bundle.origin) return@addWebMessageListener
                val request = runCatching { JSONObject(message.data ?: "") }.getOrNull() ?: return@addWebMessageListener
                when (request.optString("op")) {
                    "adopt" -> adopt(request.optString("token").ifEmpty { null }) { reply.postMessage(it) }
                    "report" -> if (adopted) report(request.optJSONObject("result"))
                }
            }
            val token = admission.issue(binding)
            created.loadUrl(bundle.originUrl + PROBE_PATH + "#t=" + token)
        }

        private fun adopt(token: String?, send: (String) -> Unit) {
            val session = if (!adopted && admission.claim(token, binding) { rowCurrent(context, it) })
                sharedRowSession(context, row) else null
            if (session == null) {
                send(JSONObject().put("ok", false).toString())
                return finish(SyncProbePolicy.HostCode.REFUSED.code)
            }
            adopted = true
            val state = log.read(row)
            val cursors = JSONObject()
            for ((uid, stoken) in state.cursors) cursors.put(uid, stoken)
            send(JSONObject().put("ok", true).put("session", session).put("cursors", cursors).putOpt("next", state.next)
                .put("maxPages", SyncProbePolicy.MAX_PAGES).put("deadlineMs", SyncProbePolicy.PAGE_DEADLINE_MS).toString())
        }

        private fun report(result: JSONObject?) {
            val parsed = result?.let { runCatching { parse(it) }.getOrNull() }?.takeIf(SyncProbePolicy::valid)
            if (parsed == null) return finish("failed")
            finish(parsed.code, counts = SyncProbePolicy.TYPES.map { parsed.types.getValue(it) }, cursors = parsed.cursors, next = parsed.next)
        }

        private fun parse(json: JSONObject): SyncProbePolicy.Report {
            val types = json.getJSONObject("types")
            val cursors = json.getJSONObject("cursors")
            return SyncProbePolicy.Report(
                json.getString("code"), json.getLong("wallMs"),
                types.keys().asSequence().associateWith { type ->
                    types.getJSONObject(type).let {
                        SyncProbePolicy.Counts(it.getInt("collections"), it.getInt("items"), it.getLong("bytes"), it.getInt("parseFailures"))
                    }
                },
                cursors.keys().asSequence().associateWith { cursors.getString(it) },
                if (json.isNull("next")) null else json.getString("next"),
            )
        }

        /**
         * Ends the run once: token revoked, view destroyed, profile wiped, one log line, job told.
         * After [rendererGone] the view only takes destroy(): any other call on it is undefined.
         */
        fun finish(
            code: String, keepLog: Boolean = true,
            counts: List<SyncProbePolicy.Counts> = SyncProbeLog.zeroCounts(), cursors: Map<String, String>? = null,
            next: String? = null, rendererGone: Boolean = false,
        ) {
            if (finished) return
            finished = true
            main.removeCallbacks(timeout)
            runCatching { AccountManager.get(context).removeOnAccountsUpdatedListener(accounts) }
            admission.revoke()
            view?.let { v ->
                if (!rendererGone) {
                    runCatching { WebViewCompat.removeWebMessageListener(v, CHANNEL) }
                    v.stopLoading()
                }
                v.destroy()
                viewsDestroyedForTesting++
                // Wiping needs the last view gone, which completes after destroy().
                main.post { runCatching { discard(profile) } }
            }
            view = null
            if (active === this) active = null
            if (keepLog && rowCurrent(context, row)) runCatching {
                log.append(row, SyncProbeLog.Run(startedAt, code, SystemClock.elapsedRealtime() - startedWall,
                    Process.getElapsedCpuTime() - startedCpu, counts), cursors, next)
            }.onFailure { Logger.log.warning("Sync probe log not written: ${it.javaClass.name}") }
            else log.delete()
            done()
        }

        /**
         * Profiles this process has not loaded are deleted. A profile WebView has loaded stays in
         * memory until the process ends and cannot be deleted before then (IllegalStateException),
         * and asking for it by name loads it, so those are only wiped; the first run of a later
         * process deletes them. Profiles of earlier runs in this process were wiped when they
         * ended and are left alone.
         */
        private fun sweepProfiles() = runCatching {
            for (name in ProfileStore.getInstance().allProfileNames)
                if (name.startsWith(PROFILE_PREFIX) && (name == profile || name !in usedProfiles)) discard(name)
        }

        private fun discard(name: String) {
            val store = ProfileStore.getInstance()
            try {
                store.deleteProfile(name)
            } catch (_: IllegalStateException) {
                store.getProfile(name)?.let {
                    it.cookieManager.removeAllCookies(null)
                    it.webStorage.deleteAllData()
                }
            }
        }
    }
}
