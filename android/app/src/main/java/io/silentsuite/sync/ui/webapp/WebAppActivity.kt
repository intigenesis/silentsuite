/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.AssetManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.util.AndroidRuntimeException
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.VisibleForTesting
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.LocaleManagerCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.NotificationPermissionFlow
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.NotificationUtils
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.SequenceInputStream

/**
 * Shows the web app's login and calendar pages from files packaged into the app.
 *
 * The pages are answered locally under the hosted web app's address, because
 * the sync server accepts browser requests from that address only; direct
 * requests to that origin are handled locally. The Settings channel requires a local
 * document and an exact account row. The view signs in separately, and native
 * sync, reminders and widgets do not depend on it.
 * Its stored data lives in a web storage profile of its own, one per Android
 * account (see [WebAppAccountBinding]). Hosted accounts only.
 *
 * The debug alias accepts the same account name, type and creation ID as [newIntent].
 */
class WebAppActivity : BaseActivity() {
    private var webView: WebView? = null
    private var boundRow: ExactAccountIdentity? = null
    private var boundProfile: String? = null
    private var listeningForAccounts = false
    private var settingsChannel: WebSettingsChannel? = null
    private var permissionFlow: NotificationPermissionFlow? = null
    private var homeStatus: WebHomeStatus? = null
    private val isInternalEntry get() = intent.component?.className == WebAppActivity::class.java.name
    internal val isHome get() = isInternalEntry && intent.getBooleanExtra(EXTRA_HOME, false)
    /** The first-open sync choice of a row still in setup. Every exit reports a [SetupOutcome]. */
    internal val isSetup get() = isInternalEntry && !isHome && intent.getBooleanExtra(EXTRA_SETUP, false)
    private val upgrading get() = isInternalEntry && !isHome && !isSetup && intent.getBooleanExtra(EXTRA_UPGRADE, false)
    private var upgradeDialog: androidx.appcompat.app.AlertDialog? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(), resultRegistryForTesting ?: activityResultRegistry,
    ) {
        permissionFlow?.onNotificationResult()?.let(::dispatchPermission)
    }
    internal var taskReminderHidden = false
    // Rotation retains the exact request. Process death discards it instead of replaying a picker result.
    internal class ExportState : ViewModel() {
        data class Pending(val row: ExactAccountIdentity, val profile: String, val type: String, val uid: String?)
        var pending: Pending? = null
        var writing = false
    }

    private val exportState by lazy { ViewModelProvider(this)[ExportState::class.java] }
    private val exportPicker = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(), resultRegistryForTesting ?: activityResultRegistry,
    ) { result ->
        val state = exportState
        val pending = state.pending ?: return@registerForActivityResult
        state.pending = null
        val uri = result.data?.data ?: return@registerForActivityResult
        if (result.resultCode != RESULT_OK || uri.scheme != "content" || !matchesBoundRow(pending.row) ||
            boundProfile != pending.profile) return@registerForActivityResult
        state.writing = true
        lifecycleScope.launch {
            try {
                val success = withContext(Dispatchers.IO) {
                    runCatching {
                        WebTransfers(applicationContext, pending.row, pending.profile)
                            .export(pending.type, pending.uid, uri)
                    }.getOrDefault(false)
                }
                if (matchesBoundRow(pending.row)) Toast.makeText(this@WebAppActivity,
                    if (success) R.string.export_data_success else R.string.export_data_failed, Toast.LENGTH_LONG).show()
            } finally {
                state.writing = false
            }
        }
    }

    internal fun pickExport(intent: Intent, pending: ExportState.Pending): Boolean {
        if (exportState.pending != null || exportState.writing || !matchesBoundRow(pending.row)) return false
        exportState.pending = pending
        return try {
            exportPicker.launch(intent)
            true
        } catch (_: RuntimeException) {
            exportState.pending = null
            false
        }
    }

    private val accountsListener = OnAccountsUpdateListener { closeUnlessStillBound() }

    /** The web view on screen, or null while a message is shown instead. Read by tests only. */
    @get:VisibleForTesting
    internal val webViewForTesting: WebView? get() = webView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        EngineHost.webActivityCreated()

        val calendar = WebCalendar.get()
        val name = intent.getStringExtra(EXTRA_ACCOUNT)
        val type = intent.getStringExtra(EXTRA_ACCOUNT_TYPE)
        val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
        if (isSetup) {
            val row = if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank()) null
                else ExactAccountIdentity(type, name, creationId)
            // Stale only when the row no longer waits for this choice; anything else that stops the
            // page is a failure, so setup asks again instead of configuring without a choice.
            if (row == null || WebHome.setupPending(this, row) != true) return endSetup(SetupOutcome.STALE)
            if (!WebHome.canOpenSetup(row)) return endSetup(SetupOutcome.FAILED)
        }
        if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank()) {
            finish()
            return
        }
        val row = ExactAccountIdentity(type, name, creationId)
        // Recents retains the original upgrade intent across process death. The saved
        // account choice, scoped to this creation ID, decides whether it became home.
        if (upgrading && WebHome.choice(this, row) == true) intent.putExtra(EXTRA_HOME, true)
        if (!isHome && !calendar.canOpenInBuild()) return refuse(R.string.web_calendar_missing_bundle)
        if (upgrading && !WebHome.canUpgrade(this, row)) return openNativeDashboard(row, leaveWeb = true)
        if (isHome) WebHome.recoveryReason(this, row)?.let { return openRecovery(row, it) }
        if (isHome && !WebHome.canOpen(this, row)) return openNativeDashboard(row, leaveWeb = true)
        val bundle = calendar.bundle() ?: return if (isHome) openNativeDashboard(row, leaveWeb = true)
            else refuse(R.string.web_calendar_missing_bundle)
        when (calendar.availability(row, bundle)) {
            WebCalendar.Availability.AVAILABLE -> Unit
            WebCalendar.Availability.BUILD_DISABLED, WebCalendar.Availability.MISSING_BUNDLE ->
                return refuse(R.string.web_calendar_missing_bundle)
            WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> return refuse(R.string.web_calendar_unsupported_webview)
            WebCalendar.Availability.HOSTED_ACCOUNT_REQUIRED -> return refuse(R.string.web_calendar_needs_hosted_account)
            WebCalendar.Availability.UNAVAILABLE -> return refuse(null)
        }
        val profile = calendar.enabledProfile(row, bundle) ?: return if (isHome)
            openNativeDashboard(row, leaveWeb = true) else refuse(null)
        if (isInternalEntry && !calendar.claimView(profile.name, this)) return refuse(null)
        boundRow = row
        boundProfile = profile.name
        // Saved history belongs to this profile and to the exact row that saved it.
        val history = savedInstanceState?.takeIf {
            it.getString(STATE_PROFILE) == profile.name && it.getString(EXTRA_CREATION_ID) == row.creationId
        }
        taskReminderHidden = history?.getBoolean(STATE_TASK_REMINDER_HIDDEN) == true
        showWebView(bundle, row, profile.name, history)
        if (webView == null || isFinishing) return
        AccountManager.get(this).addOnAccountsUpdatedListener(accountsListener, null, false, arrayOf(App.accountType))
        listeningForAccounts = true
        if (isHome) {
            permissionFlow = NotificationPermissionFlow(
                savedInstanceState?.getBoolean(STATE_NOTIFICATION_PENDING) == true,
                savedInstanceState?.getBoolean(STATE_RUNTIME_STARTED) == true,
            ).also {
                dispatchPermission(it.start(notificationDueForTesting ?: NotificationUtils.shouldRequestPermission(this)))
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (isHome) ReminderDelivery.rebuild(this)
        // Picks up interval, Wi-Fi-only and account changes made since the job was scheduled.
        if (isHome) BackgroundRefresh.schedule(applicationContext)
        closeUnlessStillBound()
        if (isFinishing) return
        if (upgrading) webView?.postDelayed(upgradeTimeout, 10_000L)
        settingsChannel?.resume()
        homeStatus?.refresh()
    }

    /**
     * Closes the screen when its account was removed, or removed and added
     * again. Runs on every resume and whenever the app's accounts change.
     */
    private fun closeUnlessStillBound() {
        val row = boundRow ?: return
        if (isSetup) {
            when {
                WebHome.setupPending(this, row) != true -> endSetup(SetupOutcome.STALE)
                !WebHome.canOpenSetup(row) || WebCalendar.get().enabledProfile(row)?.name != boundProfile ->
                    endSetup(SetupOutcome.FAILED)
            }
            return
        }
        if (WebCalendar.get().enabledProfile(row)?.name != boundProfile || (isHome && !WebHome.canOpen(this, row))) {
            if (!isHome) return closeProfile()
            // A device sign-out in progress for this row closes the home; its own screen continues.
            if (DeviceSignOut.readMarker(this)?.row == row) return closeProfile()
            WebHome.recoveryReason(this, row)?.let { return openRecovery(row, it) }
            openNativeDashboard(row, leaveWeb = true)
        }
    }

    override fun onPause() {
        webView?.removeCallbacks(upgradeTimeout)
        settingsChannel?.pause()
        // The web view writes cookies to disk only now and then. Without this, a
        // sign-in refreshed just before the app is killed is lost and the next
        // start cannot restore the session.
        val view = webView
        if (view != null && WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            WebViewCompat.getProfile(view).cookieManager.flush()
        }
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_NOTIFICATION_PENDING, permissionFlow?.notificationRequestPending == true)
        outState.putBoolean(STATE_RUNTIME_STARTED, permissionFlow?.runtimePermissionFlowStarted == true)
        val view = webView ?: return
        outState.putBoolean(STATE_TASK_REMINDER_HIDDEN, taskReminderHidden)
        view.saveState(outState)
        outState.putString(STATE_PROFILE, boundProfile)
        outState.putString(EXTRA_CREATION_ID, boundRow?.creationId)
    }

    override fun onDestroy() {
        upgradeDialog?.dismiss()
        if (listeningForAccounts) AccountManager.get(this).removeOnAccountsUpdatedListener(accountsListener)
        destroyWebView()
        EngineHost.webActivityDestroyed()
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWebView(bundle: WebAppBundle, row: ExactAccountIdentity, profile: String, savedInstanceState: Bundle?) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
            return unsupportedWebView(row)
        val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, EngineHost.visiblePaths(bundle))
        val view = try {
            if (BuildConfig.DEBUG && webViewCreationFailsForTesting) throw AndroidRuntimeException("test")
            WebView(this)
        } catch (_: RuntimeException) {
            // A missing, disabled or updating WebView package throws here.
            return if (isHome) leaveHome(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                else refuse(R.string.web_calendar_unsupported_webview)
        }
        // Must happen before the view does anything else.
        try {
            WebViewCompat.setProfile(view, profile)
            WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
                // The bundle registers no service worker; one that appears anyway gets nothing.
                override fun shouldInterceptRequest(request: WebResourceRequest) = blocked()
            })
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            // The person signs in with the web app's own form; the view offers to save nothing.
            saveFormData = false
        }
        val channel = try {
            WebSystemBars.listen(view, bundle) { dark ->
                if (webView === view) webDarkTheme = dark
            }
            if (isInternalEntry && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebSettingsChannel(view, bundle, row, currentRow = {
                    resultIsStillBound(view, bundle, row, profile)
                }, actions = WebSettingsActions(this, profile), setup = isSetup,
                    upgradeSession = if (upgrading) { restored ->
                        view.post { onUpgradeSession(row, restored) }
                    } else null,
                ).also { it.register(lifecycleScope) }
            } else null
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }
        if (upgrading && channel == null) {
            view.destroy()
            return openNativeDashboard(row, leaveWeb = true)
        }
        if ((isHome || isSetup) && channel == null) {
            view.destroy()
            return unsupportedWebView(row)
        }
        settingsChannel = channel
        // Read the preferred language before Android falls back to matching native resources.
        val preferredLanguage = AppCompatDelegate.getApplicationLocales()[0]
            ?: LocaleManagerCompat.getSystemLocales(this)[0]
        val webLanguage = when (preferredLanguage?.language) {
            "de" -> "de"
            "it" -> "it"
            else -> "en"
        }

        // A comment preserves the exported HTML and its CSP script hashes.
        val languageMarker = "<!--android-web-language:$webLanguage-->".toByteArray()

        var pageFailed = false
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val load = if (request.isForMainFrame) channel?.startMainRequest() else null
                val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)
                if (BuildConfig.DEBUG)
                    requestObserverForTesting?.invoke(request.url, decision == WebAppRequestPolicy.Request.Network)
                return when (decision) {
                    is WebAppRequestPolicy.Request.Bundled -> bundled(bundle, decision.path, 200, "OK") { stream ->
                        if (!request.isForMainFrame || request.isRedirect ||
                            bundle.file(decision.path)?.contentType != "text/html") return@bundled stream
                        val document = if (channel != null && load != null)
                            channel.markAssetResponse(load, decision.path, stream)
                        else stream
                        SequenceInputStream(ByteArrayInputStream(languageMarker), document)
                    }
                    WebAppRequestPolicy.Request.NotFound -> bundled(bundle, bundle.notFoundPath, 404, "Not Found") { stream ->
                        if (request.isForMainFrame)
                            SequenceInputStream(ByteArrayInputStream(languageMarker), stream)
                        else stream
                    }
                    WebAppRequestPolicy.Request.MethodNotAllowed -> empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> null
                    WebAppRequestPolicy.Request.Blocked -> blocked()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return true
                if (request.isRedirect) {
                    channel?.navigationRefused()
                    return true
                }
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> openInBrowser(request.url)
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                pageFailed = false
                channel?.navigationStarted()
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                channel?.locationChanged(url)
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                WebSystemBars.observeTheme(view)
                channel?.pageCommitted(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                WebSystemBars.observeTheme(view)
                channel?.pageFinished(url)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) mainFrameFailed(request)
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                if (request.isForMainFrame) mainFrameFailed(request)
            }

            private fun mainFrameFailed(request: WebResourceRequest) {
                pageFailed = true
                channel?.navigationRefused()
                // Other pages fail into the bundled not-found page; without the start page there is nothing to show.
                // Leave after this callback returns, not while the view is still delivering it.
                if (isHome && request.url.path == bundle.startPath)
                    view.post { if (webView === view) leaveHome(row, WebHome.RecoveryReason.START_FAILED) }
                // Not from inside the view's own callback, which still uses it.
                if (isSetup) window.decorView.post { endSetup(SetupOutcome.FAILED) }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The view cannot be used again; close the screen instead of crashing the app.
                // Setup reports to the screen that opened it rather than reopening the account.
                if (isSetup) endSetup(SetupOutcome.FAILED)
                else if (isHome) leaveHome(row, WebHome.RecoveryReason.RENDERER_CRASHED)
                else if (isInternalEntry) openNativeDashboard(row, leaveWeb = true) else closeProfile()
                return true
            }
        }
        // The default client denies every permission request, file chooser and new window.
        view.webChromeClient = WebChromeClient()

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            if (isHome) homeStatus = WebHomeStatus(this@WebAppActivity, row, this)
            addView(view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            // BaseActivity pads the content for the system bars; the keyboard is left to this view.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            v.setPadding(0, 0, 0, (keyboard - bars).coerceAtLeast(0))
            insets
        }
        setContentView(container)
        webView = view
        // A broken page or missing bridge must never strand an existing user at sign-in.
        if (upgrading) {
            view.alpha = 0f
            view.setOnTouchListener { _, _ -> true }
            view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            container.addView(android.widget.ProgressBar(this), 0)
        }
        if (!isInternalEntry) WebCalendar.get().attachView(profile, this)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // A failed page and the sign-in form have no menu. Recovery must work without the bridge.
                val url = view.url
                val atLogin = url.isNullOrEmpty() || url == "about:blank" || Uri.parse(url).path == bundle.startPath
                if (isSetup) {
                    endSetup(SetupOutcome.CANCELLED)
                } else if (upgrading) {
                    openNativeDashboard(row, leaveWeb = true)
                } else if (view.canGoBack()) {
                    view.goBack()
                } else if (isHome && (pageFailed || atLogin) && matchesBoundRow(row)) {
                    openNativeDashboard(row, leaveWeb = false)
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (savedInstanceState == null || view.restoreState(savedInstanceState) == null) {
            // The fragment tells the login page which account this view belongs to.
            if (isSetup) view.loadUrl(bundle.originUrl + WebSettingsChannel.SETUP_PATH)
            else view.loadUrl(bundle.originUrl + bundle.startPath + "#android-account=" + Uri.encode(row.name))
        }
    }

    private fun resultIsStillBound(view: WebView, bundle: WebAppBundle, row: ExactAccountIdentity, profile: String): Boolean =
        runCatching {
            webView === view && !isFinishing && !isDestroyed && App.postLoginBootstrapSucceeded &&
                WebCalendar.get().enabledProfile(row, bundle)?.name == profile &&
                if (isSetup) WebHome.setupPending(this, row) == true
                else AccountSettings.setupState(AccountManager.get(this), Account(row.name, row.type),
                    PostLoginSetupMigration.isBootstrapped(this)) == PostLoginSetupState.COMPLETE
        }.getOrDefault(false)

    private fun bundled(
        bundle: WebAppBundle, path: String, status: Int, reason: String,
        decorate: (InputStream) -> InputStream = { it },
    ): WebResourceResponse = WebBundleResponses.bundled(bundle, path, status, reason, decorate)

    private fun blocked() = WebBundleResponses.blocked()

    private fun empty(status: Int, reason: String) = WebBundleResponses.empty(status, reason)

    private fun openInBrowser(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // No browser: the link simply does not open.
        }
    }

    private fun destroyWebView() {
        boundProfile?.let { WebCalendar.get().detachView(it, this) }
        val view = webView ?: return
        webView = null
        settingsChannel?.close()
        settingsChannel = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private fun unsupportedWebView(row: ExactAccountIdentity) {
        if (isHome) leaveHome(row, WebHome.RecoveryReason.WEBVIEW_OUTDATED)
        else refuse(R.string.web_calendar_unsupported_webview)
    }

    /** A screen that cannot be shown: setup reports a failure, other entries explain or close. */
    private fun refuse(message: Int?) {
        if (upgrading && boundRow != null) openNativeDashboard(checkNotNull(boundRow), leaveWeb = true)
        else if (isSetup) endSetup(SetupOutcome.FAILED)
        else if (message == null) finish()
        else showMessage(message)
    }

    internal enum class SetupOutcome(val result: Int) {
        SAVED(RESULT_OK), CANCELLED(RESULT_CANCELED), STALE(RESULT_FIRST_USER), FAILED(RESULT_FIRST_USER + 1);

        companion object {
            fun of(result: Int) = entries.firstOrNull { it.result == result } ?: FAILED
        }
    }

    internal fun endSetup(outcome: SetupOutcome) {
        if (!isSetup || isFinishing) return
        setResult(outcome.result)
        boundRow = null
        destroyWebView()
        finish()
    }

    /**
     * Web home failed on this device. A row that still chose it gets the recovery screen, with the
     * device check's reason when there is one; any other row goes to the native overview as before.
     */
    private fun leaveHome(row: ExactAccountIdentity, reason: WebHome.RecoveryReason) {
        if (WebHome.optedIn(this, row)) openRecovery(row, WebHome.capabilityFailure(this, row) ?: reason)
        else openNativeDashboard(row, leaveWeb = true)
    }

    private fun openRecovery(row: ExactAccountIdentity, reason: WebHome.RecoveryReason) {
        startActivity(WebRecoveryActivity.newIntent(this, row, reason))
        closeProfile()
    }

    private val upgradeTimeout = Runnable { boundRow?.let { onUpgradeSession(it, false) } }

    private fun onUpgradeSession(row: ExactAccountIdentity, restored: Boolean) {
        if (!upgrading || !matchesBoundRow(row) ||
            !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) return
        if (!restored || settingsChannel?.onAppPage() != true || !WebHome.finishUpgrade(this, row)) return openNativeDashboard(row, leaveWeb = true)
        intent.putExtra(EXTRA_HOME, true)
        val view = checkNotNull(webView)
        val container = view.parent as LinearLayout
        container.removeViewAt(0)
        homeStatus = WebHomeStatus(this, row, container).also { it.refresh() }
        view.bringToFront()
        view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        view.setOnTouchListener(null)
        view.alpha = 1f
        ReminderDelivery.rebuild(this)
        BackgroundRefresh.schedule(applicationContext)
        upgradeDialog = androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle(R.string.overview_upgrade_title)
            .setMessage(R.string.overview_upgrade_message)
            .setPositiveButton(R.string.overview_upgrade_next) { _, _ ->
                upgradeDialog = androidx.appcompat.app.AlertDialog.Builder(this)
                    .setTitle(R.string.overview_upgrade_sync_title)
                    .setMessage(R.string.overview_upgrade_sync)
                    .setPositiveButton(android.R.string.ok, null)
                    .show()
            }
            .setNegativeButton(R.string.skip, null)
            .show()
    }

    internal fun openNativeDashboard(row: ExactAccountIdentity, leaveWeb: Boolean) {
        startActivity(AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId))
        if (leaveWeb) closeProfile()
    }

    internal fun hasBundledNotes(): Boolean =
        WebCalendar.get().bundle()?.file("/notes/")?.contentType == "text/html"

    internal fun systemSyncChanged() {
        settingsChannel?.systemSyncChanged()
    }

    internal fun isInternalView() = isInternalEntry && !isFinishing && !isDestroyed

    internal fun matchesBoundRow(row: ExactAccountIdentity) =
        boundRow == row && webView != null && !isFinishing && !isDestroyed &&
            WebCalendar.get().current(row) && WebCalendar.get().enabledProfile(row)?.name == boundProfile

    internal fun requestReminderPermission() {
        if (isHome && NotificationUtils.shouldRequestPermission(this)) {
            NotificationUtils.markPermissionRequested(this)
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun dispatchPermission(action: NotificationPermissionFlow.Action) {
        val row = boundRow ?: return
        val account = Account(row.name, row.type)
        if (!WebHome.canOpen(this, row)) return
        when (action) {
            NotificationPermissionFlow.Action.LAUNCH_NOTIFICATION_REQUEST -> {
                NotificationUtils.markPermissionRequested(this)
                if (WebHome.canOpen(this, row)) notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            NotificationPermissionFlow.Action.CONTINUE_RUNTIME_PERMISSIONS ->
                if (!AccountSettings.limitedIntegrations(AccountManager.get(this), account))
                    PermissionsActivity.requestForAccount(this, account, row.creationId)
            NotificationPermissionFlow.Action.NONE, NotificationPermissionFlow.Action.WAIT_FOR_NOTIFICATION_RESULT -> Unit
        }
    }

    internal fun closeProfile() {
        boundRow = null
        destroyWebView()
        finish()
    }

    private fun showMessage(message: Int) {
        val text = TextView(this)
        text.setText(message)
        text.gravity = Gravity.CENTER
        val padding = (24 * resources.displayMetrics.density).toInt()
        text.setPadding(padding, padding, padding, padding)
        setContentView(text)
    }

    companion object {
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_ACCOUNT_TYPE = "accountType"
        private const val EXTRA_CREATION_ID = "creationId"
        private const val STATE_TASK_REMINDER_HIDDEN = "webapp.task_reminder_hidden"
        private const val STATE_PROFILE = "webapp.profile"
        internal const val EXTRA_UPGRADE = "webapp.upgrade"
        private const val EXTRA_HOME = "webapp.home"
        private const val EXTRA_SETUP = "webapp.setup"
        private const val STATE_NOTIFICATION_PENDING = "webapp.notification_pending"
        private const val STATE_RUNTIME_STARTED = "webapp.runtime_started"

        internal fun newIntent(context: Context, account: Account, creationId: String?): Intent =
            Intent(context, WebAppActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, account.type)
                .putExtra(EXTRA_CREATION_ID, creationId)

        internal fun homeIntent(context: Context, account: Account, creationId: String): Intent =
            newIntent(context, account, creationId).putExtra(EXTRA_HOME, true)

        internal fun setupIntent(context: Context, row: ExactAccountIdentity): Intent =
            newIntent(context, Account(row.name, row.type), row.creationId).putExtra(EXTRA_SETUP, true)

        @Volatile
        internal var resultRegistryForTesting: ActivityResultRegistry? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @Volatile
        internal var notificationDueForTesting: Boolean? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Instrumentation seam: tests load a small fixture bundle from their own APK. Null everywhere else. */
        @VisibleForTesting
        @Volatile
        internal var assetsOverride: AssetManager? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Makes the WebView constructor throw, as it does when the WebView package is missing. */
        @VisibleForTesting
        @Volatile
        internal var webViewCreationFailsForTesting = false
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @VisibleForTesting
        @Volatile
        internal var requestObserverForTesting: ((Uri, Boolean) -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}
