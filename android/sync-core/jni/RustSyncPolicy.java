// SPDX-License-Identifier: GPL-3.0-only

package io.silentsuite.sync.syncadapter;

/**
 * Calls the Rust per-item listing decision and checks hand-written expectations from the Kotlin sync managers.
 * Not used by the app. The constants mirror jni/src/lib.rs.
 */
public final class RustSyncPolicy {
    static final int CALENDAR = 0;
    static final int TASKS = 1;
    static final int ADDRESS_BOOK = 2;
    static final int READ_ONLY_ADDRESS_BOOK = 3;

    /** The run lists from the start (replayFromStart), apart from any failed items. */
    static final int REBUILD = 1;
    /** This item is in the failed set read at run start. */
    static final int ITEM_BLOCKED = 1 << 1;
    /** A different item is in that set. */
    static final int OTHER_BLOCKED = 1 << 2;
    static final int DELETED = 1 << 3;
    /** The local row has a change still to upload, including a pending deletion. */
    static final int PENDING = 1 << 4;
    /** UploadRun.keepPending: this revision was accepted in this run and is still pending. */
    static final int UPLOAD_ECHO = 1 << 5;
    /** The row is a contact (not a group) already at the listed revision. */
    static final int CONTACT_CURRENT = 1 << 6;

    /** Leave both the provider and the cached item alone. */
    static final int SKIP = 0;
    /** Keep the local edit but cache the listed item. */
    static final int KEEP_EDIT = 1;
    static final int APPLY = 2;
    /** Apply, unless the provider's own checks show that the row is already current. */
    static final int APPLY_MAY_REUSE = 3;
    /** Unknown or impossible input. The library also returns -2 if it fails internally. */
    static final int BAD_ARGUMENT = -1;

    static {
        System.loadLibrary("silentsuite_sync_jni");
    }

    private static int checks;
    private static int failures;

    private RustSyncPolicy() {}

    private static native int action(int collection, int flags);

    public static void main(String[] args) {
        int[] all = {CALENDAR, TASKS, ADDRESS_BOOK, READ_ONLY_ADDRESS_BOOK};
        int[] writable = {CALENDAR, TASKS, ADDRESS_BOOK};
        int[] retrying = {CALENDAR, ADDRESS_BOOK, READ_ONLY_ADDRESS_BOOK};

        // Incremental listing: server state wins over an edit made during the run.
        expect("incremental live", all, 0, APPLY);
        expect("incremental deleted", all, DELETED, APPLY);
        expect("incremental live, pending", all, PENDING, APPLY);
        expect("incremental deleted, pending", all, DELETED | PENDING, APPLY);

        // UploadRun.keepPending comes first in applyRemoteItems, even for a tombstone.
        expect("upload echo", all, UPLOAD_ECHO, SKIP);
        expect("upload echo, pending", all, UPLOAD_ECHO | PENDING, SKIP);
        expect("upload echo deleted", all, UPLOAD_ECHO | DELETED, SKIP);
        expect("upload echo on rebuild", all, UPLOAD_ECHO | REBUILD | PENDING, SKIP);

        // replayLocalChange, and keepsLocalEditsOfThisRun for contacts.
        expect("rebuild live, pending", writable, REBUILD | PENDING, KEEP_EDIT);
        expect("rebuild deleted, pending", writable, REBUILD | DELETED | PENDING, SKIP);
        expect("rebuild deleted", all, REBUILD | DELETED, APPLY);

        // replayKeepsStoredRevision: only tasks may keep a current row on a rebuild.
        expect("rebuild live", retrying, REBUILD, APPLY);
        expect("rebuild live task", TASKS, REBUILD, APPLY_MAY_REUSE);

        // Read-only address books keep the server's content.
        expect("read-only rebuild live, pending", READ_ONLY_ADDRESS_BOOK, REBUILD | PENDING, APPLY);
        expect("read-only rebuild deleted, pending", READ_ONLY_ADDRESS_BOOK,
                REBUILD | DELETED | PENDING, APPLY);
        expect("read-only current contact, pending", READ_ONLY_ADDRESS_BOOK,
                CONTACT_CURRENT | PENDING, APPLY);

        // ContactsSyncManager.processItem: an echo from an earlier run keeps the edit.
        expect("current contact, pending", ADDRESS_BOOK, CONTACT_CURRENT | PENDING, KEEP_EDIT);
        expect("current contact", ADDRESS_BOOK, CONTACT_CURRENT, APPLY);
        expect("current contact deleted, pending", ADDRESS_BOOK,
                CONTACT_CURRENT | DELETED | PENDING, APPLY);

        // A failed item is reapplied, but never over a local change (hasLocalChange).
        expect("retry blocked live", retrying, ITEM_BLOCKED, APPLY);
        expect("retry blocked live among others", retrying, ITEM_BLOCKED | OTHER_BLOCKED, APPLY);
        expect("retry blocked deleted", retrying, ITEM_BLOCKED | DELETED, APPLY);
        expect("retry blocked live, pending", retrying, ITEM_BLOCKED | PENDING, SKIP);
        expect("retry blocked deleted, pending", retrying, ITEM_BLOCKED | DELETED | PENDING, SKIP);
        expect("rebuild blocked, pending", retrying, REBUILD | ITEM_BLOCKED | PENDING, SKIP);

        // canReuse: other live items during a retry that is not also a rebuild.
        expect("retry other live", retrying, OTHER_BLOCKED, APPLY_MAY_REUSE);
        expect("retry other deleted", retrying, OTHER_BLOCKED | DELETED, APPLY);
        expect("retry other on rebuild", retrying, REBUILD | OTHER_BLOCKED, APPLY);
        int[] writableRetrying = {CALENDAR, ADDRESS_BOOK};
        expect("retry other live, pending", writableRetrying, OTHER_BLOCKED | PENDING, KEEP_EDIT);
        expect("retry other deleted, pending", writableRetrying,
                OTHER_BLOCKED | DELETED | PENDING, SKIP);
        expect("read-only retry other live, pending", READ_ONLY_ADDRESS_BOOK,
                OTHER_BLOCKED | PENDING, APPLY);
        expect("read-only retry other deleted, pending", READ_ONLY_ADDRESS_BOOK,
                OTHER_BLOCKED | DELETED | PENDING, APPLY);

        expect("unknown collection", 4, 0, BAD_ARGUMENT);
        expect("negative collection", -1, 0, BAD_ARGUMENT);
        expect("smallest collection", Integer.MIN_VALUE, 0, BAD_ARGUMENT);
        expect("unknown flag", ADDRESS_BOOK, 1 << 7, BAD_ARGUMENT);
        expect("all bits", ADDRESS_BOOK, -1, BAD_ARGUMENT);
        expect("sign bit", CALENDAR, Integer.MIN_VALUE, BAD_ARGUMENT);
        expect("blocked task", TASKS, ITEM_BLOCKED, BAD_ARGUMENT);
        expect("task with blocked others", TASKS, OTHER_BLOCKED, BAD_ARGUMENT);
        expect("contact revision on calendar", CALENDAR, CONTACT_CURRENT, BAD_ARGUMENT);
        expect("contact revision on tasks", TASKS, CONTACT_CURRENT, BAD_ARGUMENT);

        if (failures > 0)
            throw new AssertionError(failures + " of " + checks + " sync policy checks failed");
        System.out.println(checks + " sync policy checks passed");
    }

    private static void expect(String name, int[] collections, int flags, int expected) {
        for (int collection : collections)
            expect(name, collection, flags, expected);
    }

    private static void expect(String name, int collection, int flags, int expected) {
        checks++;
        int actual = action(collection, flags);
        if (actual == expected)
            return;
        failures++;
        System.err.println("FAIL " + name + " [collection " + collection + "]: expected "
                + expected + ", got " + actual);
    }
}
