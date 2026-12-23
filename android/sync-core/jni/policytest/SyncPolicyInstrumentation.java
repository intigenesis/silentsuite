// SPDX-License-Identifier: GPL-3.0-only

package io.silentsuite.sync.policytest;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;

import io.silentsuite.sync.syncadapter.RustSyncPolicy;

/**
 * Runs the shared RustSyncPolicy checks on a device and reports their own output, including the count.
 * Result codes: -1 passed, 1 failed. Android itself reports 0 when the process crashes.
 */
public final class SyncPolicyInstrumentation extends Instrumentation {
    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override
    public void onStart() {
        super.onStart();
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        PrintStream stream = new PrintStream(output, true);
        System.setOut(stream);
        System.setErr(stream);

        int code = Activity.RESULT_FIRST_USER;
        try {
            RustSyncPolicy.main(new String[0]);
            code = Activity.RESULT_OK;
        } catch (Throwable failure) {
            // Includes a library that does not load and a missing native method.
            failure.printStackTrace(stream);
        }

        Bundle result = new Bundle();
        result.putString(REPORT_KEY_STREAMRESULT, output.toString());
        finish(code, result);
    }
}
