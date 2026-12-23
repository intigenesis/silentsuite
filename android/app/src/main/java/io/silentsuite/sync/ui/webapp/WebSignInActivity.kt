/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.lifecycle.lifecycleScope
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ProfileStore
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.setup.SessionHandoff
import io.silentsuite.sync.ui.setup.WebSessionAdmission
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.SequenceInputStream
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Signs in once through the bundled web app and hands that session to a new Android account.
 *
 * The page runs in a fresh storage profile that is deleted afterwards; the account's web home
 * later receives its copy of the session from the account itself. Only this view gets the setup
 * bridge, and the bridge answers only a verified bundled sign-in document while the screen is
 * in front. Nothing here saves the view's state, so no credential reaches saved state or intents.
 */
class WebSignInActivity : BaseActivity() {
    private var webView: WebView? = null
    private var profileName: String? = null
    private val handoff = SessionHandoff { SystemClock.elapsedRealtime() }
    private val loads = AtomicLong()
    @Volatile private var servedMarker: Pair<Long, String>? = null
    private var verifiedLoad = -1L
    private var resumed = false
    private var admitting = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        EngineHost.webActivityCreated()
        val bundle = WebCalendar.get().bundle()
        if (!entryAllowed() || bundle == null) return finish()
        deleteStaleProfiles()
        val name = PROFILE_PREFIX + UUID.randomUUID().toString().replace("-", "")
        val view = WebView(this)
        try {
            WebViewCompat.setProfile(view, name)
            WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
                override fun shouldInterceptRequest(request: WebResourceRequest) = WebBundleResponses.blocked()
            })
            WebSystemBars.listen(view, bundle) { dark ->
                if (webView === view) webDarkTheme = dark
            }
            WebViewCompat.addWebMessageListener(view, BRIDGE, setOf(bundle.originUrl)) { sender, message, origin, mainFrame, reply ->
                if (sender === view && mainFrame && WebAppRequestPolicy.Origin.of(origin.toString()) == bundle.origin &&
                    message.type == WebMessageCompat.TYPE_STRING) receive(view, bundle, message.data, reply)
            }
        } catch (_: RuntimeException) {
            view.destroy()
            return finish()
        }
        profileName = name
        webView = view
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            saveFormData = false
        }
        val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, EngineHost.visiblePaths(bundle))
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val load = if (request.isForMainFrame) loads.incrementAndGet() else null
                return when (val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)) {
                    is WebAppRequestPolicy.Request.Bundled -> WebBundleResponses.bundled(bundle, decision.path, 200, "OK") { stream ->
                        if (load == null || request.isRedirect || bundle.file(decision.path)?.contentType != "text/html")
                            return@bundled stream
                        // A leading comment keeps the doctype and the hashed scripts unchanged.
                        val marker = "android-setup-${UUID.randomUUID()}"
                        servedMarker = load to marker
                        SequenceInputStream("<!--$marker-->".byteInputStream(), stream)
                    }
                    WebAppRequestPolicy.Request.NotFound -> WebBundleResponses.bundled(bundle, bundle.notFoundPath, 404, "Not Found")
                    WebAppRequestPolicy.Request.MethodNotAllowed -> WebBundleResponses.empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> null
                    WebAppRequestPolicy.Request.Blocked -> WebBundleResponses.blocked()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame || request.isRedirect) return true
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> try {
                        startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE))
                    } catch (_: ActivityNotFoundException) {
                    }
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                verifiedLoad = -1
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                WebSystemBars.observeTheme(view)
            }

            override fun onPageFinished(view: WebView, url: String) {
                WebSystemBars.observeTheme(view)
                val (load, marker) = servedMarker ?: return
                if (load != loads.get()) return
                // An error page or a network document at the same address cannot carry this marker.
                view.evaluateJavascript(
                    "(Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('android-setup-')) || {}).data"
                ) { result ->
                    if (result == JSONObject.quote(marker) && load == loads.get()) verifiedLoad = load
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                handoff.cancel()
                finish()
                return true
            }
        }
        view.webChromeClient = WebChromeClient()
        setContentView(view)
        view.loadUrl(bundle.originUrl + bundle.startPath)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onDestroy() {
        EngineHost.webActivityDestroyed()
        handoff.cancel()
        webView?.let { view ->
            webView = null
            runCatching { WebViewCompat.removeWebMessageListener(view, BRIDGE) }
            view.destroy()
        }
        super.onDestroy()
    }

    private fun receive(view: WebView, bundle: WebAppBundle, raw: String?, reply: JavaScriptReplyProxy) {
        val path = runCatching { URI(view.url).rawPath }.getOrNull()
        if (isFinishing || !resumed || verifiedLoad != loads.get() || path != bundle.startPath || raw == null ||
            raw.length > SessionHandoff.MAX_SESSION_CHARS + 1024) return send(reply, error = "unavailable")
        val fields = runCatching {
            val json = JSONObject(raw)
            json.keys().asSequence().associateWith { json.get(it) }
        }.getOrNull() ?: return send(reply, error = "invalid")
        when (fields["op"]) {
            "begin" -> if (fields.keys == setOf("v", "op") && fields["v"] == 1 && !admitting)
                send(reply, JSONObject().put("attempt", handoff.begin()))
            else send(reply, error = "invalid")
            "session" -> {
                val message = SessionHandoff.parse(fields)?.let(handoff::claim) ?: return send(reply, error = "invalid")
                admitting = true
                lifecycleScope.launch {
                    val outcome = withContext(Dispatchers.IO) { WebSessionAdmission(applicationContext).admit(message) }
                    admitting = false
                    when (outcome) {
                        is WebSessionAdmission.Outcome.Committed -> {
                            // Consent for the home profile; opening the home repairs an interrupted one.
                            runCatching { WebCalendar.get().enable(io.silentsuite.sync.ui.ExactAccountIdentity(
                                outcome.account.type, outcome.account.name, outcome.creationId)) }
                            send(reply, JSONObject().put("outcome", "committed"))
                            setResult(RESULT_OK, Intent()
                                .putExtra(EXTRA_ACCOUNT, outcome.account.name)
                                .putExtra(EXTRA_CREATION_ID, outcome.creationId))
                            finish()
                        }
                        is WebSessionAdmission.Outcome.Rejected ->
                            send(reply, JSONObject().put("outcome", "rejected").put("reason", outcome.reason))
                        WebSessionAdmission.Outcome.Unknown -> {
                            send(reply, JSONObject().put("outcome", "unknown"))
                            finish()
                        }
                    }
                }
            }
            else -> send(reply, error = "invalid")
        }
    }

    private fun send(reply: JavaScriptReplyProxy, result: JSONObject? = null, error: String? = null) {
        val message = (result ?: JSONObject()).put("v", 1)
        if (error != null) message.put("error", error)
        runCatching { reply.postMessage(message.toString()) }
    }

    /** Profiles of earlier sign-ins that ended with the process. */
    private fun deleteStaleProfiles() {
        runCatching {
            val store = ProfileStore.getInstance()
            store.allProfileNames.filter { it.startsWith(PROFILE_PREFIX) }.forEach { runCatching { store.deleteProfile(it) } }
        }
    }

    override fun finish() {
        super.finish()
        val name = profileName ?: return
        profileName = null
        // Deleting needs the view gone; it is destroyed before the next frame.
        window.decorView.post {
            webView?.let { it.destroy(); webView = null }
            runCatching { ProfileStore.getInstance().deleteProfile(name) }
        }
    }

    companion object {
        const val EXTRA_ACCOUNT = "account"
        const val EXTRA_CREATION_ID = "creationId"
        private const val BRIDGE = "silentSuiteAndroidSetup"
        private const val PROFILE_PREFIX = "websignin-"

        /** Debug builds only, until sign-out ends the shared session everywhere. */
        fun entryAllowed(): Boolean =
            BuildConfig.DEBUG && WebHomeBuildFlag.allowsEntry() &&
                WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)

        fun newIntent(context: Context) = Intent(context, WebSignInActivity::class.java)
    }
}
