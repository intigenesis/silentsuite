/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.app.job.JobParameters
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Debug builds only: starts one probe run per delivered job (callbacks arrive on the main thread). */
class SyncProbeJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        if (SyncProbeSwitch.delivery(this, params) != SyncProbePolicy.Delivery.RUN) return false
        val decision = EngineHost.start(this, SyncProbeSwitch.enabled(this)) { jobFinished(params, false) }
        return decision == SyncProbePolicy.Start.RUN
    }

    /** The system stopped the job: end the run now. Not rescheduled; the next period runs anyway. */
    override fun onStopJob(params: JobParameters): Boolean {
        EngineHost.cancelRun()
        return false
    }
}

/** Debug builds only; requires DUMP, which the shell holds and apps do not. */
class SyncProbeToggleReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.hasExtra(EXTRA_ENABLED)) SyncProbeSwitch.set(context.applicationContext, intent.getBooleanExtra(EXTRA_ENABLED, false))
    }

    companion object {
        const val EXTRA_ENABLED = "enabled"
    }
}
