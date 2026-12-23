/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/
//! Discards local changes instead of uploading them, before remote listing.
//! Use this in place of UploadRun for every read-only collection and for the
//! active Birthdays calendar. The adapter has no way to send an item.

use std::collections::HashSet;

/// Dirty rows handled per run, besides room for blocked ones. SyncManager
/// repeats only after a full upload batch, so a restore is always one pass
/// and any further edits wait for the next run.
const MAX_ROWS: usize = 30;

/// The server's item as last cached under its item UID, not its iCalendar or vCard UID.
pub struct Cached<C> {
    pub etag: String,
    pub deleted: bool,
    pub content: C,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unavailable {
    /// The row has a UUID but names no item, so there is nothing to look up.
    ItemUid,
    /// The cached copy is missing or a tombstone.
    LiveCopy,
}

/// Propagate every storage and decoding error. All errors abort the run.
pub trait Adapter {
    type Error;
    type Row;
    type Content;

    /// Fail when the run was paused, superseded or interrupted.
    fn check_run(&mut self) -> Result<(), Self::Error>;
    /// Runs before either query. Calendars fold changed exceptions into their
    /// master row, address books process label group edits without marking contacts.
    fn prepare(&mut self) -> Result<(), Self::Error>;
    fn deleted(&mut self) -> Result<Vec<Self::Row>, Self::Error>;
    /// Exclude deletions. Address books apply the limit to contacts and groups separately.
    fn dirty(&mut self, limit: usize) -> Result<Vec<Self::Row>, Self::Error>;
    fn file_name(row: &Self::Row) -> Option<&str>;
    /// Whether the row's UUID is set. An empty value counts. For a group it is the file name.
    fn has_uuid(&mut self, row: &Self::Row) -> Result<bool, Self::Error>;
    /// Contact groups have no content restore. Their edit is only marked clean.
    fn is_group(row: &Self::Row) -> bool;

    /// Clear only the deleted flag. A row that is also dirty must stay dirty.
    fn reset_deleted(&mut self, row: &Self::Row) -> Result<(), Self::Error>;
    fn delete_local(&mut self, row: Self::Row) -> Result<(), Self::Error>;
    fn cached(&mut self, uid: &str) -> Result<Option<Cached<Self::Content>>, Self::Error>;
    /// Decode first and fail on empty or invalid content before touching the
    /// row. Then write the first entry and the etag, keeping the file name.
    fn apply(
        &mut self,
        row: &mut Self::Row,
        remote: &Cached<Self::Content>,
    ) -> Result<(), Self::Error>;
    /// Clear the dirty flag and any upload marker. None keeps the stored etag.
    /// A group also takes its current members as its cached memberships.
    fn clear_dirty(&mut self, row: &Self::Row, etag: Option<&str>) -> Result<(), Self::Error>;
    /// Runs after the rows, even when there were none. Address books mark
    /// groups whose members changed in contacts that are still dirty.
    fn finish(&mut self) -> Result<(), Self::Error>;

    /// The storage error to report for a row that cannot be restored.
    fn unavailable(reason: Unavailable) -> Self::Error;
}

/// Pass the same failed UID set as the listing. Those rows keep their flags.
///
/// Returns how many changes were discarded. Notify the user only once the
/// listing ends in Complete or Skipped, as failed runs report no count. A row
/// both deleted and dirty counts twice, as in SyncManager.
pub fn discard_local_changes<A: Adapter>(
    adapter: &mut A,
    blocked: &HashSet<String>,
) -> Result<usize, A::Error> {
    adapter.check_run()?;
    adapter.prepare()?;
    let mut discarded = 0;

    // No cancellation checks between rows: SyncManager finishes this bounded
    // local work, then stops before the listing.
    for row in adapter.deleted()? {
        if is_blocked::<A>(&row, blocked) {
            continue;
        }
        adapter.reset_deleted(&row)?;
        discarded += 1;
    }

    // Query after the resets. Providers usually mark a deleted row dirty too,
    // and it must get the server's content back in this same run.
    for mut row in adapter.dirty(MAX_ROWS + blocked.len())? {
        if is_blocked::<A>(&row, blocked) {
            continue;
        }
        if adapter.has_uuid(&row)? {
            let etag = restore(adapter, &mut row)?;
            adapter.clear_dirty(&row, etag.as_deref())?;
        } else {
            // It was only ever local, so the server has nothing to restore.
            adapter.delete_local(row)?;
        }
        discarded += 1;
    }

    adapter.finish()?;
    adapter.check_run()?;
    Ok(discarded)
}

fn is_blocked<A: Adapter>(row: &A::Row, blocked: &HashSet<String>) -> bool {
    A::file_name(row).is_some_and(|uid| blocked.contains(uid))
}

fn restore<A: Adapter>(adapter: &mut A, row: &mut A::Row) -> Result<Option<String>, A::Error> {
    if A::is_group(row) {
        return Ok(None);
    }
    let Some(uid) = A::file_name(row) else {
        return Err(A::unavailable(Unavailable::ItemUid));
    };
    let remote = match adapter.cached(uid)? {
        Some(remote) if !remote.deleted => remote,
        _ => return Err(A::unavailable(Unavailable::LiveCopy)),
    };
    adapter.apply(row, &remote)?;
    Ok(Some(remote.etag))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Clone)]
    pub(crate) struct Row {
        id: usize,
        uuid: bool,
        uid: Option<String>,
        group: bool,
        dirty: bool,
        deleted: bool,
        text: &'static str,
        etag: String,
    }

    type TestResult<T> = Result<T, &'static str>;

    #[derive(Default)]
    pub(crate) struct Store {
        /// None once the row was deleted from the provider.
        rows: Vec<Option<Row>>,
        cache: HashMap<String, (bool, &'static str)>,
        /// Master row whose changed exception prepare() has to fold in.
        exception_of: Option<usize>,
        fail: Option<&'static str>,
        cancel_during: Option<&'static str>,
        cancelled: bool,
        limits: Vec<usize>,
        log: Vec<&'static str>,
    }

    impl Store {
        /// Edited rows "0", "1", ... with a newer live copy in the cache.
        pub(crate) fn new(count: usize) -> Self {
            let row = |id: usize| Row {
                id,
                uuid: true,
                uid: Some(id.to_string()),
                group: false,
                dirty: true,
                deleted: false,
                text: "local",
                etag: "old".into(),
            };
            Self {
                rows: (0..count).map(|id| Some(row(id))).collect(),
                cache: (0..count)
                    .map(|id| (id.to_string(), (false, "server")))
                    .collect(),
                ..Self::default()
            }
        }

        fn row(&mut self, id: usize) -> &mut Row {
            self.rows[id].as_mut().unwrap()
        }

        fn local_only(&mut self, id: usize) {
            let row = self.row(id);
            row.uuid = false;
            row.uid = None;
            self.cache.remove(&id.to_string());
        }

        fn step(&mut self, step: &'static str) -> TestResult<()> {
            if self.fail == Some(step) {
                return Err(step);
            }
            if self.cancel_during == Some(step) {
                self.cancelled = true;
            }
            self.log.push(step);
            Ok(())
        }

        fn run(&mut self) -> TestResult<usize> {
            discard_local_changes(self, &HashSet::new())
        }

        fn select(&self, wanted: impl Fn(&Row) -> bool) -> Vec<Row> {
            self.rows
                .iter()
                .flatten()
                .filter(|r| wanted(r))
                .cloned()
                .collect()
        }

        fn assert_restored(&mut self, id: usize) {
            let row = self.row(id);
            assert!(!row.dirty && !row.deleted);
            assert_eq!((row.text, row.etag.as_str()), ("server", "new"));
        }

        fn assert_edited(&mut self, id: usize) {
            let row = self.row(id);
            assert!(row.dirty);
            assert_eq!((row.text, row.etag.as_str()), ("local", "old"));
        }
    }

    impl Adapter for Store {
        type Error = &'static str;
        type Row = Row;
        type Content = &'static str;

        fn check_run(&mut self) -> TestResult<()> {
            if self.cancelled {
                Err("cancel")
            } else {
                Ok(())
            }
        }

        fn prepare(&mut self) -> TestResult<()> {
            self.step("prepare")?;
            if let Some(id) = self.exception_of.take() {
                self.row(id).dirty = true;
            }
            Ok(())
        }

        fn deleted(&mut self) -> TestResult<Vec<Row>> {
            self.step("deleted")?;
            Ok(self.select(|r| r.deleted))
        }

        fn dirty(&mut self, limit: usize) -> TestResult<Vec<Row>> {
            self.step("dirty")?;
            self.limits.push(limit);
            let mut rows = self.select(|r| r.dirty && !r.deleted);
            rows.truncate(limit);
            Ok(rows)
        }

        fn file_name(row: &Row) -> Option<&str> {
            row.uid.as_deref()
        }

        fn has_uuid(&mut self, row: &Row) -> TestResult<bool> {
            self.step("uuid")?;
            Ok(row.uuid)
        }

        fn is_group(row: &Row) -> bool {
            row.group
        }

        fn reset_deleted(&mut self, row: &Row) -> TestResult<()> {
            self.step("reset")?;
            self.row(row.id).deleted = false;
            Ok(())
        }

        fn delete_local(&mut self, row: Row) -> TestResult<()> {
            self.step("delete")?;
            self.rows[row.id] = None;
            Ok(())
        }

        fn cached(&mut self, uid: &str) -> TestResult<Option<Cached<&'static str>>> {
            self.step("cached")?;
            Ok(self.cache.get(uid).map(|&(deleted, content)| Cached {
                etag: "new".into(),
                deleted,
                content,
            }))
        }

        fn apply(&mut self, row: &mut Row, remote: &Cached<&'static str>) -> TestResult<()> {
            self.step("apply")?;
            row.text = remote.content;
            row.etag = remote.etag.clone();
            // Leaves the flags to clear_dirty.
            let stored = self.row(row.id);
            stored.text = row.text;
            stored.etag = row.etag.clone();
            Ok(())
        }

        fn clear_dirty(&mut self, row: &Row, etag: Option<&str>) -> TestResult<()> {
            self.step("clear")?;
            let stored = self.row(row.id);
            stored.dirty = false;
            if let Some(etag) = etag {
                stored.etag = etag.to_owned();
            }
            Ok(())
        }

        fn finish(&mut self) -> TestResult<()> {
            self.step("finish")
        }

        fn unavailable(reason: Unavailable) -> &'static str {
            match reason {
                Unavailable::ItemUid => "no item uid",
                Unavailable::LiveCopy => "no live copy",
            }
        }
    }

    #[test]
    fn edits_and_deletions_return_to_the_server_copy_in_one_run() {
        let mut store = Store::new(3);
        store.row(1).deleted = true;
        store.row(2).deleted = true;
        store.row(2).dirty = false;
        // One edit, one deletion that is also dirty (counted twice), one plain deletion.
        assert_eq!(store.run(), Ok(4));
        store.assert_restored(0);
        store.assert_restored(1);
        let plain = store.row(2);
        assert!(!plain.deleted);
        assert_eq!((plain.text, plain.etag.as_str()), ("local", "old"));
        assert_eq!(store.run(), Ok(0));
    }

    #[test]
    fn rows_that_were_only_local_are_deleted_without_a_cache_lookup() {
        let mut store = Store::new(2);
        store.local_only(0);
        store.local_only(1);
        store.row(1).deleted = true;
        assert_eq!(store.run(), Ok(3));
        assert!(store.rows.iter().all(Option::is_none));
        assert!(!store.log.contains(&"cached"));
    }

    #[test]
    fn group_edits_are_only_marked_clean_and_keep_their_etag() {
        let mut store = Store::new(1);
        store.row(0).group = true;
        store.cache.clear();
        assert_eq!(store.run(), Ok(1));
        assert_eq!(
            store.log,
            ["prepare", "deleted", "dirty", "uuid", "clear", "finish"]
        );
        let group = store.row(0);
        assert!(!group.dirty);
        assert_eq!((group.text, group.etag.as_str()), ("local", "old"));
    }

    #[test]
    fn a_row_without_a_live_server_copy_aborts_and_keeps_its_edit() {
        for (case, error) in [
            ("unnamed", "no item uid"),
            ("missing", "no live copy"),
            ("tombstone", "no live copy"),
        ] {
            let mut store = Store::new(3);
            match case {
                "unnamed" => store.row(1).uid = None,
                "missing" => {
                    store.cache.remove("1");
                }
                _ => store.cache.get_mut("1").unwrap().0 = true,
            }
            assert_eq!(store.run(), Err(error), "{case}");
            store.assert_restored(0);
            store.assert_edited(1);
            store.assert_edited(2);
            assert!(!store.log.contains(&"finish"));
        }
    }

    #[test]
    fn blocked_rows_keep_their_flags_and_do_not_use_up_the_limit() {
        let mut store = Store::new(33);
        store.row(1).deleted = true;
        let blocked = HashSet::from(["0".to_owned(), "1".to_owned()]);
        // 32 rows are dirty and not deleted, including the blocked first one.
        assert_eq!(discard_local_changes(&mut store, &blocked), Ok(31));
        assert_eq!(store.limits, [32]);
        store.assert_edited(0);
        store.assert_edited(1);
        assert!(store.row(1).deleted);
        for id in 2..33 {
            store.assert_restored(id);
        }
    }

    #[test]
    fn edits_beyond_the_limit_wait_for_the_next_run() {
        let mut store = Store::new(31);
        assert_eq!(store.run(), Ok(30));
        assert_eq!(store.limits, [30]);
        store.assert_edited(30);
        assert_eq!(store.run(), Ok(1));
        store.assert_restored(30);
    }

    #[test]
    fn a_master_marked_by_its_changed_exception_is_restored_in_the_same_run() {
        let mut store = Store::new(1);
        store.row(0).dirty = false;
        store.exception_of = Some(0);
        assert_eq!(store.run(), Ok(1));
        store.assert_restored(0);
    }

    #[test]
    fn cancellation_stops_before_any_write_or_after_the_whole_pass() {
        let mut store = Store::new(2);
        store.cancelled = true;
        assert_eq!(store.run(), Err("cancel"));
        assert!(store.log.is_empty());

        store.cancelled = false;
        store.cancel_during = Some("cached");
        assert_eq!(store.run(), Err("cancel"));
        store.assert_restored(0);
        store.assert_restored(1);
        assert_eq!(store.log.last(), Some(&"finish"));
    }

    #[test]
    fn every_failure_aborts_at_its_step_and_the_next_run_recovers() {
        let steps = [
            "prepare", "deleted", "reset", "dirty", "uuid", "cached", "apply", "clear", "uuid",
            "delete", "finish",
        ];
        let store = || {
            let mut store = Store::new(2);
            store.row(0).deleted = true;
            store.local_only(1);
            store
        };
        let mut clean = store();
        assert_eq!(clean.run(), Ok(3));
        assert_eq!(clean.log, steps);

        for step in steps {
            let mut store = store();
            store.fail = Some(step);
            assert_eq!(store.run(), Err(step));
            let reached = steps.iter().position(|s| *s == step).unwrap();
            assert_eq!(store.log, steps[..reached]);
            store.fail = None;
            assert!(store.run().is_ok());
            store.assert_restored(0);
            assert!(store.rows[1].is_none());
        }
    }
}
