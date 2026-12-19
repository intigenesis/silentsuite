/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.TextView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.utils.ProgressDialogHelper
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.MfaCodeProvider
import io.silentsuite.sync.ui.setup.MfaFailure
import io.silentsuite.sync.ui.setup.MfaLoginInterceptor
import io.silentsuite.sync.ui.setup.MfaMessages
import com.google.android.material.textfield.TextInputLayout
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI

open class ChangeEncryptionPasswordActivity : BaseActivity() {

    protected lateinit var account: Account
    private lateinit var accountCreationId: String
    lateinit var progress: Dialog

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val extras = intent.extras ?: run {
            finish()
            return
        }
        val requestedAccount = extras.getParcelable<Account>(EXTRA_ACCOUNT)
        val creationId = extras.getString(EXTRA_CREATION_ID)?.takeIf { it.isNotBlank() }
        val exactAccount = if (requestedAccount != null && creationId != null) {
            ExactAccountRouting.validate(requestedAccount, creationId, io.silentsuite.sync.App.accountType, AccountManager.get(this))
        } else null
        account = exactAccount ?: run {
            finish()
            return
        }
        accountCreationId = requireNotNull(creationId)

        supportActionBar!!.setDisplayHomeAsUpEnabled(true)

        setContentView(R.layout.change_encryption_password)
        findViewById<TextView>(R.id.account_name).text = account.name
    }

    fun onCancelClicked(v: View) {
        finish()
    }

    fun changePasswordError(e: Exception) {
        progress.dismiss()
        MaterialAlertDialogBuilder(this)
                .setTitle(R.string.change_password_failed)
                .setIcon(R.drawable.ic_error_dark)
                .setMessage(e.localizedMessage)
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    // dismiss
                }.show()
    }

    private fun showChangeOnWeb(settings: AccountSettings) {
        val builder = MaterialAlertDialogBuilder(this)
                .setTitle(R.string.mfa_title)
                .setMessage(R.string.mfa_change_password_on_web)
        // Only the hosted service has a known web app; a self-hosted server's address may differ.
        val server = URI(Constants.etebaseServiceUrl)
        if ((settings.uri ?: server).host == server.host) {
            builder.setPositiveButton(R.string.mfa_open_web) { _, _ ->
                try {
                    startActivity(Intent(Intent.ACTION_VIEW,
                            Constants.webAppUri.buildUpon().appendEncodedPath("settings/security").build()))
                } catch (_: ActivityNotFoundException) {
                }
            }.setNegativeButton(R.string.mfa_cancel, null)
        } else {
            builder.setPositiveButton(android.R.string.ok, null)
        }
        builder.show()
    }

    fun changePasswordDo(old_password: String, new_password: String) {
        val settings = AccountSettings(this, account)

        lifecycleScope.launch {
            try {
                val changed = withContext(Dispatchers.IO) {
                    if (ExactAccountRouting.validate(account, accountCreationId, io.silentsuite.sync.App.accountType,
                            AccountManager.get(applicationContext)) == null)
                        return@withContext false
                    passwordChangeOverride?.let { return@withContext it(this@ChangeEncryptionPasswordActivity, old_password, new_password) }
                    HttpClient.Builder(this@ChangeEncryptionPasswordActivity).setForeground(true).build().use { httpClient ->
                        Logger.log.info("Loging in with old password")
                        // The native SDK cannot add the second factor that a password change needs, so
                        // accounts with 2FA change it on the web. The declined challenge expires unused.
                        val mfa = MfaLoginInterceptor(MfaCodeProvider { _, _, _ -> null })
                        val http = httpClient.okHttpClient.newBuilder().addInterceptor(mfa).build()
                        val client = EtebaseClientCertificates.client(applicationContext, http, settings.uri?.toString())
                        val etebase = try {
                            loginForPasswordChange(settings) { username ->
                                com.etebase.client.Account.login(client, username, old_password)
                            }
                        } catch (e: Exception) {
                            throw mfa.failure() ?: e
                        }
                        Logger.log.info("Login successful")

                        if (ExactAccountRouting.validate(account, accountCreationId, io.silentsuite.sync.App.accountType,
                                AccountManager.get(applicationContext)) == null)
                            return@withContext false
                        etebase.changePassword(new_password)

                        if (ExactAccountRouting.validate(account, accountCreationId, io.silentsuite.sync.App.accountType,
                                AccountManager.get(applicationContext)) == null)
                            return@withContext false
                        val saved = etebase.save(null)
                        synchronized(io.silentsuite.sync.SessionRenewal.pairLock(account.name)) {
                            // The password change revoked this session's renewal grant on the server.
                            // Clear it before the new session lands; the next expiry asks to sign in.
                            AccountSettings.writeVerified(AccountManager.get(applicationContext), account,
                                AccountSettings.KEY_ETEBASE_REFRESH, null)
                            settings.etebaseSession = saved
                        }
                        true
                    }
                }

                if (!changed) {
                    progress.dismiss()
                    finish()
                    return@launch
                }

                progress.dismiss()
                MaterialAlertDialogBuilder(this@ChangeEncryptionPasswordActivity)
                        .setTitle(R.string.change_encryption_password_success_title)
                        .setMessage(R.string.change_encryption_password_success_body)
                        .setPositiveButton(android.R.string.ok) { _, _ ->
                            this@ChangeEncryptionPasswordActivity.finish()
                        }.show()

                syncRequestOverride?.invoke(applicationContext, account)
                    ?: requestSync(applicationContext, account, userInitiated = false)
            } catch (e: MfaFailure) {
                progress.dismiss()
                // Declining the code step here means the account has 2FA; anything else is an error.
                val message = MfaMessages.text(this@ChangeEncryptionPasswordActivity, e)
                if (message == null) showChangeOnWeb(settings)
                else MaterialAlertDialogBuilder(this@ChangeEncryptionPasswordActivity)
                        .setTitle(R.string.change_password_failed)
                        .setIcon(R.drawable.ic_error_dark)
                        .setMessage(message)
                        .setPositiveButton(android.R.string.ok, null)
                        .show()
            } catch (e: Exception) {
                changePasswordError(e)
            }
        }
    }

    fun changePasswordClicked(v: View) {
        val old_password_view = findViewById<TextInputLayout>(R.id.encryption_password)
        val new_password_view = findViewById<TextInputLayout>(R.id.new_encryption_password)
        val confirm_password_view = findViewById<TextInputLayout>(R.id.confirm_new_encryption_password)

        var valid = true
        val old_password = old_password_view.editText?.text.toString()
        if (old_password.isEmpty()) {
            old_password_view.error = getString(R.string.login_password_required)
            valid = false
        } else {
            old_password_view.error = null
        }
        val new_password = new_password_view.editText?.text.toString()
        if (new_password.isEmpty()) {
            new_password_view.error = getString(R.string.login_password_required)
            valid = false
        } else if (!NewPasswordRules.isLongEnough(new_password)) {
            new_password_view.error = getString(R.string.change_password_too_short, NewPasswordRules.MIN_LENGTH)
            valid = false
        } else {
            new_password_view.error = null
        }
        val confirm_password = confirm_password_view.editText?.text.toString()
        if (!NewPasswordRules.matches(new_password, confirm_password)) {
            confirm_password_view.error = getString(R.string.change_password_mismatch)
            valid = false
        } else {
            confirm_password_view.error = null
        }

        if (!valid) {
            return
        }

        MaterialAlertDialogBuilder(this)
                .setTitle(R.string.delete_collection_confirm_title)
                .setMessage(R.string.change_encryption_password_are_you_sure)
                .setPositiveButton(android.R.string.yes) { _, _ ->
                    progress = ProgressDialogHelper.createIndeterminate(
                        this,
                        R.string.change_password_progress_title,
                        getString(R.string.change_password_progress_content)
                    )
                    progress.show()
                    changePasswordDo(old_password, new_password)
                }
                .setNegativeButton(android.R.string.no) { _, _ -> }
                .create().show()
    }

    companion object {
        internal fun <T> loginForPasswordChange(settings: AccountSettings, login: (String) -> T): T =
            login(settings.username())

        internal val EXTRA_ACCOUNT = "account"
        internal const val EXTRA_CREATION_ID = "creationId"
        /** Test seam; null is always the real password-change implementation. */
        @Volatile internal var passwordChangeOverride: ((ChangeEncryptionPasswordActivity, String, String) -> Boolean)? = null
        /** Runtime-test seam; null schedules the normal provider sync. */
        @Volatile internal var syncRequestOverride: ((Context, Account) -> Unit)? = null

        fun newIntent(context: Context, account: Account, creationId: String): Intent {
            require(creationId.isNotBlank()) { "Creation ID must be nonblank" }
            val intent = Intent(context, ChangeEncryptionPasswordActivity::class.java)
            intent.putExtra(EXTRA_ACCOUNT, account)
            intent.putExtra(EXTRA_CREATION_ID, creationId)
            return intent
        }
    }
}

/** New-password checks for [ChangeEncryptionPasswordActivity]. */
internal object NewPasswordRules {
    /** Same minimum as the web app's sign-up and password change (apps/web, zod `.min(8)`). */
    const val MIN_LENGTH = 8

    fun isLongEnough(password: String) = password.length >= MIN_LENGTH

    fun matches(password: String, confirmation: String) = password == confirmation
}
