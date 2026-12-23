/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/
//! Writable collection uploads, before remote listing. Start a fresh run on
//! any error. The adapter owns the collection lease and durable state.

use std::collections::{HashMap, HashSet};

const MAX_PUSH: usize = 30;

pub trait Revision {
    fn uid(&self) -> &str;
    fn etag(&self) -> &str;
}

/// Each lookup must return the exact SDK item for that UID or a genuine miss.
/// Propagate storage and decoding errors, never treat them as missing items.
pub trait Adapter: Sized {
    type Error;
    type Row;
    type Item: Revision;
    /// Lightweight provider identity and claim token for a later live read.
    type Snapshot;

    fn check_run(&mut self) -> Result<(), Self::Error>;
    /// Before each round, fold calendar exceptions into their masters or
    /// reconcile pending contact memberships, label edits and changed groups.
    fn prepare_local(&mut self) -> Result<(), Self::Error>;
    fn deleted(&mut self) -> Result<Vec<Self::Row>, Self::Error>;
    /// Exclude deletions and apply collection-specific holds, including
    /// contacts with unresolved labels and existing groups during replay.
    fn dirty(&mut self, limit: usize) -> Result<Vec<Self::Row>, Self::Error>;
    /// After holds, before payload capture. Calendars update the outgoing
    /// sequence and prepare invitations for eligible organizer edits here.
    fn prepare_dirty(&mut self, row: &mut Self::Row) -> Result<(), Self::Error>;
    fn file_name(row: &Self::Row) -> Option<&str>;

    fn cached(&mut self, uid: &str) -> Result<Option<Self::Item>, Self::Error>;
    fn pending_create(&mut self, uid: &str) -> Result<Option<Self::Item>, Self::Error>;
    fn create(&mut self, row: &Self::Row) -> Result<Self::Item, Self::Error>;
    fn save_pending(&mut self, item: &Self::Item) -> Result<(), Self::Error>;
    fn bind(&mut self, row: &mut Self::Row, item: &Self::Item) -> Result<(), Self::Error>;

    /// Refresh mtime and payload in place, preserving UID. None means the
    /// live row could no longer be claimed. Retain its conditional write fence.
    fn capture(
        &mut self,
        row: &Self::Row,
        item: &mut Self::Item,
    ) -> Result<Option<Self::Snapshot>, Self::Error>;
    /// Refresh mtime, apply the current payload and mark this same UID deleted.
    fn tombstone(&mut self, row: &Self::Row, item: &mut Self::Item) -> Result<(), Self::Error>;

    /// Return success only for a confirmed batch. Update items in place
    /// with the accepted revisions, preserving each UID and its position.
    fn batch(&mut self, chunk: &mut [Push<Self>]) -> Result<(), Self::Error>;
    fn persist(&mut self, item: &Self::Item) -> Result<(), Self::Error>;
    fn remove_pending(&mut self, uid: &str) -> Result<(), Self::Error>;
    fn delete_local(&mut self, row: Self::Row) -> Result<(), Self::Error>;
    /// False leaves a newer edit pending. A provider failure is an error.
    fn acknowledge(
        &mut self,
        snapshot: &Self::Snapshot,
        etag: &str,
    ) -> Result<bool, Self::Error>;
    fn is_pending(&mut self, snapshot: &Self::Snapshot) -> Result<bool, Self::Error>;
}

pub struct Push<A: Adapter> {
    pub item: A::Item,
    after: After<A>,
}

enum After<A: Adapter> {
    Delete(A::Row),
    Acknowledge(A::Snapshot),
}

pub struct UploadRun<A: Adapter> {
    accepted: HashMap<String, (String, A::Snapshot)>,
    deferred: HashSet<String>,
}

impl<A: Adapter> UploadRun<A> {
    /// Pass the same failed UID set as the listing. Query fresh provider
    /// rows after every full batch, including space for skipped dirty rows.
    pub fn run(adapter: &mut A, blocked: &HashSet<String>) -> Result<Self, A::Error> {
        let mut run = Self {
            accepted: HashMap::new(),
            deferred: HashSet::new(),
        };
        loop {
            adapter.check_run()?;
            adapter.prepare_local()?;
            let deleted = adapter.deleted()?;
            let dirty = adapter.dirty(MAX_PUSH + blocked.len() + run.deferred.len())?;
            adapter.check_run()?;
            let mut chunk = Vec::with_capacity(MAX_PUSH);
            for (mut row, deleting) in deleted
                .into_iter()
                .map(|r| (r, true))
                .chain(dirty.into_iter().map(|r| (r, false)))
            {
                if let Some(uid) = A::file_name(&row) {
                    if blocked.contains(uid) || (!deleting && run.deferred.contains(uid)) {
                        continue;
                    }
                }
                adapter.check_run()?;
                // Overfetch compensates for blocked rows. Prepare only rows
                // reached in this batch so the next round cannot invite twice.
                if !deleting {
                    adapter.prepare_dirty(&mut row)?;
                }
                let mut item = Self::prepare(adapter, &mut row)?;
                let after = if deleting {
                    adapter.tombstone(&row, &mut item)?;
                    After::Delete(row)
                } else {
                    let Some(snapshot) = adapter.capture(&row, &mut item)? else {
                        continue;
                    };
                    After::Acknowledge(snapshot)
                };
                chunk.push(Push { item, after });
                if chunk.len() == MAX_PUSH {
                    break;
                }
            }

            adapter.check_run()?;
            let full = chunk.len() == MAX_PUSH;
            if !chunk.is_empty() {
                run.push(adapter, chunk)?;
            }
            if !full {
                return Ok(run);
            }
        }
    }

    fn prepare(adapter: &mut A, row: &mut A::Row) -> Result<A::Item, A::Error> {
        if let Some(uid) = A::file_name(row) {
            if let Some(item) = adapter.cached(uid)? {
                return Ok(item);
            }
            // An unconfirmed batch may already have reached the server.
            if let Some(item) = adapter.pending_create(uid)? {
                return Ok(item);
            }
        }
        let item = adapter.create(row)?;
        // A provider row must never name a new item we cannot recover.
        adapter.save_pending(&item)?;
        adapter.bind(row, &item)?;
        Ok(item)
    }

    fn push(&mut self, adapter: &mut A, mut chunk: Vec<Push<A>>) -> Result<(), A::Error> {
        adapter.batch(&mut chunk)?;
        // Finish admitted work even on pause. No provider acknowledgment
        // or deletion until every confirmed revision has been persisted.
        for push in &chunk {
            adapter.persist(&push.item)?;
            adapter.remove_pending(push.item.uid())?;
        }
        for Push { item, after } in chunk {
            match after {
                After::Delete(row) => adapter.delete_local(row)?,
                After::Acknowledge(snapshot) => {
                    let clean = adapter.acknowledge(&snapshot, item.etag())?;
                    if !clean {
                        self.deferred.insert(item.uid().to_owned());
                    }
                    self.accepted
                        .insert(item.uid().to_owned(), (item.etag().to_owned(), snapshot));
                }
            }
        }
        Ok(())
    }

    /// Supply Local::pending_upload_etag for this listing item. Recheck even
    /// a clean acknowledgment: the row may have changed since that write.
    pub fn pending_etag<'a>(
        &self,
        adapter: &mut A,
        uid: &str,
        etag: &'a str,
    ) -> Result<Option<&'a str>, A::Error> {
        if let Some((accepted, snapshot)) = self.accepted.get(uid) {
            if accepted == etag && adapter.is_pending(snapshot)? {
                return Ok(Some(etag));
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[derive(Clone, Default)]
    pub(crate) struct Row {
        id: usize,
        uid: Option<String>,
        version: usize,
        dirty: bool,
        deleted: bool,
    }

    #[derive(Clone)]
    pub(crate) struct Item {
        uid: String,
        payload: String,
        etag: String,
    }

    impl Revision for Item {
        fn uid(&self) -> &str {
            &self.uid
        }

        fn etag(&self) -> &str {
            &self.etag
        }
    }

    type TestResult<T> = Result<T, &'static str>;

    #[derive(Default)]
    pub(crate) struct Store {
        rows: Vec<Row>,
        creates: usize,
        pending: HashMap<String, Item>,
        cached: HashMap<String, Item>,
        server: HashMap<String, String>,
        pub(crate) fail: Option<&'static str>,
        batches: Vec<Vec<String>>,
        limits: Vec<usize>,
        prepared: usize,
        pub(crate) edit_during_batch: bool,
        prepared_ids: Vec<usize>,
        acknowledged: Vec<usize>,
    }

    impl Store {
        pub(crate) fn new(count: usize) -> Self {
            Self {
                rows: (0..count)
                    .map(|id| Row {
                        id,
                        dirty: true,
                        ..Row::default()
                    })
                    .collect(),
                ..Self::default()
            }
        }

        fn check(&self, step: &'static str) -> TestResult<()> {
            if self.fail == Some(step) {
                Err(step)
            } else {
                Ok(())
            }
        }

        fn run(&mut self) -> TestResult<UploadRun<Self>> {
            UploadRun::run(self, &HashSet::new())
        }
    }

    impl Adapter for Store {
        type Error = &'static str;
        type Row = Row;
        type Item = Item;
        type Snapshot = (usize, usize);

        fn check_run(&mut self) -> TestResult<()> {
            self.check("cancel")
        }

        fn prepare_local(&mut self) -> TestResult<()> {
            self.check("prepare")?;
            self.prepared += 1;
            Ok(())
        }

        fn deleted(&mut self) -> TestResult<Vec<Row>> {
            assert_eq!(self.prepared, self.limits.len() + 1);
            Ok(self.rows.iter().filter(|r| r.deleted).cloned().collect())
        }

        fn dirty(&mut self, limit: usize) -> TestResult<Vec<Row>> {
            self.limits.push(limit);
            Ok(self
                .rows
                .iter()
                .filter(|r| r.dirty && !r.deleted)
                .take(limit)
                .cloned()
                .collect())
        }

        fn prepare_dirty(&mut self, row: &mut Row) -> TestResult<()> {
            self.check("invite")?;
            self.prepared_ids.push(row.id);
            Ok(())
        }

        fn file_name(row: &Row) -> Option<&str> {
            row.uid.as_deref()
        }

        fn cached(&mut self, uid: &str) -> TestResult<Option<Item>> {
            Ok(self.cached.get(uid).cloned())
        }

        fn pending_create(&mut self, uid: &str) -> TestResult<Option<Item>> {
            self.check("load")?;
            Ok(self.pending.get(uid).cloned())
        }

        fn create(&mut self, _: &Row) -> TestResult<Item> {
            self.creates += 1;
            Ok(Item {
                uid: self.creates.to_string(),
                payload: String::new(),
                etag: String::new(),
            })
        }

        fn save_pending(&mut self, item: &Item) -> TestResult<()> {
            self.check("save")?;
            self.pending.insert(item.uid.clone(), item.clone());
            Ok(())
        }

        fn bind(&mut self, row: &mut Row, item: &Item) -> TestResult<()> {
            assert!(self.pending.contains_key(item.uid()));
            row.uid = Some(item.uid.clone());
            self.rows[row.id].uid = row.uid.clone();
            Ok(())
        }

        fn capture(&mut self, row: &Row, item: &mut Item) -> TestResult<Option<Self::Snapshot>> {
            if self.fail == Some("pause before") {
                self.fail = Some("cancel");
            }
            if self.fail == Some("claim") {
                return Ok(None);
            }
            item.payload = row.version.to_string();
            Ok(Some((row.id, row.version)))
        }

        fn tombstone(&mut self, _: &Row, item: &mut Item) -> TestResult<()> {
            item.payload = "deleted".into();
            Ok(())
        }

        fn batch(&mut self, chunk: &mut [Push<Self>]) -> TestResult<()> {
            assert!(!chunk.is_empty() && chunk.len() <= MAX_PUSH);
            assert!(self.batches.len() < 4, "repeated a deferred batch");
            self.batches
                .push(chunk.iter().map(|p| p.item.uid.clone()).collect());
            self.check("unsent")?;
            for p in chunk {
                self.server.insert(p.item.uid.clone(), p.item.payload.clone());
                p.item.etag = format!("rev-{}", p.item.payload);
            }
            if self.edit_during_batch {
                for row in &mut self.rows {
                    row.version += 1;
                }
            }
            if self.fail == Some("pause after") {
                self.fail = Some("cancel");
            }
            self.check("lost")
        }

        fn persist(&mut self, item: &Item) -> TestResult<()> {
            if item.uid == "2" {
                self.check("persist second")?;
            }
            self.cached.insert(item.uid.clone(), item.clone());
            Ok(())
        }

        fn remove_pending(&mut self, uid: &str) -> TestResult<()> {
            assert!(self.cached.contains_key(uid));
            self.check("remove")?;
            self.pending.remove(uid);
            Ok(())
        }

        fn delete_local(&mut self, row: Row) -> TestResult<()> {
            self.rows[row.id] = Row::default();
            Ok(())
        }

        fn acknowledge(&mut self, &(id, version): &Self::Snapshot, etag: &str) -> TestResult<bool> {
            self.check("ack")?;
            self.acknowledged.push(id);
            let row = &mut self.rows[id];
            assert_eq!(self.cached[row.uid.as_ref().unwrap()].etag, etag);
            row.dirty = row.version != version;
            Ok(!row.dirty)
        }

        fn is_pending(&mut self, &(id, _): &Self::Snapshot) -> TestResult<bool> {
            self.check("read")?;
            Ok(self.rows[id].dirty)
        }
    }

    #[test]
    fn invitation_failure_stops_before_creating_any_items() {
        let mut store = Store::new(1);
        store.fail = Some("invite");
        assert_eq!(store.run().err(), Some("invite"));
        assert_eq!(store.creates, 0);
        assert!(store.batches.is_empty());
    }

    #[test]
    fn pause_before_admission_stops_the_send_but_admitted_work_finishes() {
        let mut store = Store::new(1);
        store.fail = Some("pause before");
        assert_eq!(store.run().err(), Some("cancel"));
        assert!(store.batches.is_empty() && store.pending.contains_key("1"));
        store.fail = Some("pause after");
        store.run().unwrap();
        assert_eq!(store.acknowledged, [0]);
        assert!(store.cached.contains_key("1") && store.pending.is_empty());
    }

    #[test]
    fn unclaimed_create_keeps_its_identity_for_retry_without_sending() {
        let mut store = Store::new(1);
        store.fail = Some("claim");
        store.run().unwrap();
        assert!(store.batches.is_empty() && store.acknowledged.is_empty());
        assert!(store.pending.contains_key("1") && store.rows[0].dirty);
        store.fail = None;
        store.run().unwrap();
        assert_eq!(store.creates, 1);
        assert_eq!(store.acknowledged, [0]);
        assert_eq!(store.cached["1"].etag, "rev-0");
    }

    #[test]
    fn lost_or_unsent_create_reuses_the_item_with_the_latest_edit_or_deletion() {
        for failure in ["lost", "unsent"] {
            for deleted in [false, true] {
                let mut store = Store::new(1);
                store.fail = Some(failure);
                assert_eq!(store.run().err(), Some(failure));
                assert_eq!(store.server.contains_key("1"), failure == "lost");
                assert!(store.pending.contains_key("1"));
                assert!(store.cached.is_empty() && store.acknowledged.is_empty());
                store.rows[0].version += 1;
                store.rows[0].deleted = deleted;
                store.fail = None;
                store.run().unwrap();
                assert_eq!(store.creates, 1);
                assert_eq!(store.server.len(), 1);
                assert_eq!(store.server["1"], if deleted { "deleted" } else { "1" });
                assert!(store.pending.is_empty() && !store.rows[0].dirty);
                assert_eq!(store.rows[0].uid.is_none(), deleted);
            }
        }
    }

    #[test]
    fn failed_recovery_does_not_allocate_a_replacement_or_bind_an_unsaved_item() {
        let mut store = Store::new(1);
        store.fail = Some("save");
        assert_eq!(store.run().err(), Some("save"));
        assert!(store.rows[0].uid.is_none());
        store.rows[0].uid = Some("existing".into());
        store.fail = Some("load");
        assert_eq!(store.run().err(), Some("load"));
        assert_eq!(store.creates, 1);
        assert!(store.batches.is_empty());
    }

    #[test]
    fn failed_preparation_stops_before_querying_or_uploading() {
        let mut store = Store::new(1);
        store.fail = Some("prepare");
        assert!(matches!(store.run(), Err("prepare")));
        assert!(store.limits.is_empty());
        assert!(store.batches.is_empty());
        assert!(store.rows[0].dirty);
    }

    #[test]
    fn confirmed_batch_must_all_persist_before_deletes_or_acknowledgments() {
        for deleting in [false, true] {
            let mut store = Store::new(2);
            store.rows[1].deleted = deleting;
            store.fail = Some("persist second");
            assert_eq!(store.run().err(), Some("persist second"));
            assert!(store.cached.contains_key("1") && store.pending.contains_key("2"));
            assert!(store.acknowledged.is_empty());
            assert_eq!(store.rows[1].deleted, deleting);
            assert_eq!(
                store.rows[1].uid.as_deref(),
                Some(if deleting { "1" } else { "2" })
            );
            store.fail = None;
            store.run().unwrap();
            assert_eq!(store.creates, 2);
            assert!(store.pending.is_empty());
        }
    }

    #[test]
    fn cache_wins_over_stale_pending_and_ack_failure_aborts() {
        let mut store = Store::new(1);
        store.fail = Some("remove");
        assert_eq!(store.run().err(), Some("remove"));
        assert!(store.acknowledged.is_empty());
        assert!(store.cached.contains_key("1") && store.pending.contains_key("1"));
        store.fail = Some("load");
        store.run().unwrap();
        store.rows[0].dirty = true;
        store.fail = Some("ack");
        assert_eq!(store.run().err(), Some("ack"));
        assert!(store.rows[0].dirty);
        assert_eq!(store.creates, 1);
    }

    #[test]
    fn concurrent_edits_defer_a_full_batch_but_do_not_starve_later_rows() {
        let mut store = Store::new(33);
        store.rows[0].uid = Some("blocked".into());
        store.rows[1].uid = Some("deleted".into());
        store.rows[1].deleted = true;
        store.edit_during_batch = true;
        let blocked = HashSet::from(["blocked".to_owned(), "deleted".to_owned()]);
        let run = UploadRun::run(&mut store, &blocked).unwrap();
        assert_eq!(store.limits, [32, 62]);
        assert_eq!(store.prepared_ids, (2..33).collect::<Vec<_>>());
        assert_eq!(store.batches.len(), 2);
        assert_eq!(store.batches[0].len(), 30);
        assert_eq!(store.batches[1], ["31"]);
        assert_eq!(run.deferred.len(), 31);
        assert!(store.rows[1].deleted);
        assert_eq!(run.pending_etag(&mut store, "1", "rev-0"), Ok(Some("rev-0")));
        store.fail = Some("read");
        assert_eq!(run.pending_etag(&mut store, "1", "later"), Ok(None));
        assert_eq!(run.pending_etag(&mut store, "other", "rev-0"), Ok(None));
        assert_eq!(run.pending_etag(&mut store, "1", "rev-0"), Err("read"));
        store.fail = None;
        store.rows[2].dirty = false;
        assert_eq!(run.pending_etag(&mut store, "1", "rev-0"), Ok(None));
    }

    #[test]
    fn an_edit_after_a_clean_acknowledgment_also_protects_the_exact_echo() {
        let mut store = Store::new(1);
        let run = store.run().unwrap();
        assert!(run.deferred.is_empty());
        assert_eq!(run.pending_etag(&mut store, "1", "rev-0"), Ok(None));
        store.rows[0].dirty = true;
        assert_eq!(run.pending_etag(&mut store, "1", "rev-0"), Ok(Some("rev-0")));
    }
}
