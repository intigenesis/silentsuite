/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** A one-way appearance signal, independent of the authenticated settings and sign-in channels. */
internal object WebSystemBars {
    private const val BRIDGE = "silentSuiteSystemBars"

    fun listen(view: WebView, bundle: WebAppBundle, onTheme: (Boolean) -> Unit) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, BRIDGE, setOf(bundle.originUrl)) { sender, message, origin, mainFrame, _ ->
            if (sender === view && mainFrame && WebAppRequestPolicy.Origin.of(origin.toString()) == bundle.origin &&
                message.type == WebMessageCompat.TYPE_STRING) {
                when (message.data) {
                    "dark" -> onTheme(true)
                    "light" -> onTheme(false)
                }
            }
        }
    }

    // next-themes resolves both explicit and system preferences on the root element.
    // onPageFinished can repeat for the same document, including fragment navigation.
    fun observeTheme(view: WebView) {
        view.evaluateJavascript("""
            (() => {
                const bars = window.$BRIDGE;
                if (!bars || bars.observing) return;
                const root = document.documentElement;
                const update = () => bars.postMessage(root.classList.contains('dark') ? 'dark' : 'light');
                new MutationObserver(update).observe(root, {attributeFilter: ['class']});
                bars.observing = true;
                update();
            })();
        """.trimIndent(), null)
    }
}
