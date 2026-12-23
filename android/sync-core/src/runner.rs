/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/
//! Drives one remote listing from the first request to certification, after
//! uploads or the read-only restore. Listing decides, this only orders the calls.

use crate::{Destination, Item, Listing, Progress};
use std::rc::Rc;

/// One SDK list response.
pub trait Page {
    /// Every row in server order, deleted ones included.
    fn items(&self) -> Vec<Item<'_>>;
    fn cursor(&self) -> Option<&str>;
    fn done(&self) -> bool;
}

/// Same adapter as the destination, so both share one cancellation and error type.
pub trait Source: Destination {
    type Page: Page;

    /// Request the page after `cursor`, or the first page for None. Keep a clone
    /// of the handle to reach payloads in `local` and `apply`: match both UID and
    /// etag, since a page may repeat a UID. Never turn an error into an empty page.
    fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<Self::Page>, Self::Error>;
}

/// Only Complete certified a listing. Any error means restart from durable state.
#[must_use]
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Complete,
    /// The cursor already matched the collection. Post-processing still ran.
    Skipped,
    /// Some items still need a retry. Report a failed run.
    Unresolved(usize),
    /// The server could not finish the listing. Treat as a temporary server error.
    Stalled,
}

/// `remote_ctag` is the cached collection's token, read once before uploads as in
/// SyncManager's prepareFetch and kept for the whole listing.
pub fn run<S: Source>(
    mut listing: Listing,
    remote_ctag: Option<&str>,
    source: &mut S,
) -> Result<Outcome, S::Error> {
    loop {
        source.check_run()?;
        let progress = match listing.before_fetch(remote_ctag, source)? {
            Progress::More(request) => {
                let page = source.fetch(request.cursor())?;
                // The run may have been cancelled while the request was in flight.
                source.check_run()?;
                let items = page.items();
                request.apply_page(&items, page.cursor(), page.done(), source)?
            }
            finished => finished,
        };
        listing = match progress {
            Progress::More(next) => next,
            Progress::Complete => return Ok(Outcome::Complete),
            Progress::Skipped => return Ok(Outcome::Skipped),
            Progress::Unresolved(count) => return Ok(Outcome::Unresolved(count)),
            Progress::Stalled => return Ok(Outcome::Stalled),
        };
    }
}

/// Provider selected at the start of the run. Only the active generated
/// birthday calendar overrides the server's write access.
#[derive(Clone, Copy)]
pub enum Target {
    Calendar,
    ActiveBirthdays,
    Tasks,
    AddressBook,
}

/// Snapshot taken under the collection lease before changing any provider row.
/// Fail the run if any of these reads fails. Tasks have no failed UID store.
pub struct Plan {
    pub target: Target,
    pub writable: bool,
    pub shared_token: Option<String>,
    pub remote_ctag: Option<String>,
    pub rebuild: bool,
    pub blocked: std::collections::HashSet<String>,
}

/// One fresh session per collection run. All three views use the same lease.
pub trait Session: Source {
    type Upload: crate::upload::Adapter<Error = Self::Error>;
    type Restore: crate::restore::Adapter<Error = Self::Error>;

    fn uploader(&mut self) -> &mut Self::Upload;
    fn restorer(&mut self) -> &mut Self::Restore;
    /// Deliver any completed calendar upload report, then retain this run
    /// for pending_etag checks in Destination::local until listing ends.
    fn after_upload(
        &mut self,
        accepted: crate::upload::UploadRun<Self::Upload>,
    ) -> Result<(), Self::Error>;
}

#[must_use]
#[derive(Debug, PartialEq, Eq)]
pub struct Report {
    pub outcome: Outcome,
    /// Discard notification count. Failed listings must not trigger a notice.
    pub discarded: usize,
}

/// Complete the local phase before fetching even when the tokens already match.
/// A local failure must never advance a cursor or certify a remote listing.
pub fn sync<S: Session>(plan: Plan, session: &mut S) -> Result<Report, S::Error> {
    use crate::Collection;

    session.check_run()?;
    let writable = plan.writable && !matches!(plan.target, Target::ActiveBirthdays);
    let collection = match plan.target {
        Target::Calendar | Target::ActiveBirthdays => Collection::Calendar,
        Target::Tasks => Collection::Tasks,
        Target::AddressBook => Collection::AddressBook { writable },
    };
    let discarded = if writable {
        let accepted = crate::upload::UploadRun::run(session.uploader(), &plan.blocked)?;
        session.after_upload(accepted)?;
        0
    } else {
        crate::restore::discard_local_changes(session.restorer(), &plan.blocked)?
    };

    let listing = Listing::new(collection, plan.shared_token, plan.rebuild, plan.blocked);
    let outcome = run(listing, plan.remote_ctag.as_deref(), session)?;
    let discarded = match outcome {
        Outcome::Complete | Outcome::Skipped => discarded,
        Outcome::Stalled | Outcome::Unresolved(_) => 0,
    };
    Ok(Report { outcome, discarded })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Action, Applied, Collection, Local};
    use std::collections::VecDeque;

    struct FakePage {
        rows: Vec<(&'static str, &'static str)>,
        cursor: Option<&'static str>,
        done: bool,
    }

    impl Page for FakePage {
        fn items(&self) -> Vec<Item<'_>> {
            self.rows
                .iter()
                .map(|(uid, body)| Item {
                    uid,
                    etag: body,
                    deleted: false,
                })
                .collect()
        }

        fn cursor(&self) -> Option<&str> {
            self.cursor
        }

        fn done(&self) -> bool {
            self.done
        }
    }

    #[derive(Default)]
    struct Fake {
        upload: crate::upload::tests::Store,
        restore: crate::restore::tests::Store,
        accepted: Option<crate::upload::UploadRun<crate::upload::tests::Store>>,
        /// Fetching past the last page fails like a lost connection.
        pages: VecDeque<FakePage>,
        page: Option<Rc<FakePage>>,
        events: Vec<String>,
        checks: usize,
        /// Counted from 1, 0 never cancels.
        cancel_at: usize,
        malformed: Option<&'static str>,
    }

    impl Fake {
        fn new(pages: Vec<FakePage>) -> Self {
            Self {
                pages: pages.into(),
                ..Self::default()
            }
        }
    }

    impl Session for Fake {
        type Upload = crate::upload::tests::Store;
        type Restore = crate::restore::tests::Store;

        fn uploader(&mut self) -> &mut Self::Upload {
            self.events.push("upload".into());
            &mut self.upload
        }

        fn restorer(&mut self) -> &mut Self::Restore {
            self.events.push("restore".into());
            &mut self.restore
        }

        fn after_upload(
            &mut self,
            accepted: crate::upload::UploadRun<Self::Upload>,
        ) -> Result<(), Self::Error> {
            self.events.push("after upload".into());
            self.accepted = Some(accepted);
            Ok(())
        }
    }

    fn plan(target: Target, writable: bool) -> Plan {
        Plan {
            target,
            writable,
            shared_token: Some("old".into()),
            remote_ctag: Some("old".into()),
            rebuild: false,
            blocked: Default::default(),
        }
    }

    #[test]
    fn upload_before_skipping_unchanged_listing() {
        let mut fake = Fake::default();
        fake.upload = crate::upload::tests::Store::new(1);
        let report = sync(plan(Target::Calendar, true), &mut fake).unwrap();
        assert_eq!(report.outcome, Outcome::Skipped);
        assert_eq!(report.discarded, 0);
        assert_eq!(fake.events, ["upload", "after upload", "post"]);
    }

    #[test]
    fn upload_failure_stops_before_fetch_or_completion() {
        let mut fake = Fake::default();
        fake.upload = crate::upload::tests::Store::new(1);
        fake.upload.fail = Some("lost");
        assert_eq!(sync(plan(Target::Calendar, true), &mut fake), Err("lost"));
        assert_eq!(fake.events, ["upload"]);
    }

    #[test]
    fn a_new_edit_protects_the_exact_echo_during_listing() {
        let rows = [("1", "rev-0"), ("1", "next")];
        let mut fake = Fake::new(vec![page(&rows, Some("end"), true)]);
        fake.upload = crate::upload::tests::Store::new(1);
        fake.upload.edit_during_batch = true;
        let mut update = plan(Target::Tasks, true);
        update.remote_ctag = Some("end".into());
        let report = sync(update, &mut fake).unwrap();
        assert_eq!(report.outcome, Outcome::Complete);
        assert_eq!(
            fake.events,
            [
                "upload",
                "after upload",
                "fetch old",
                "persist 1 next",
                "save end",
                "post",
                "complete end",
            ]
        );
    }

    #[test]
    fn active_birthdays_and_read_only_providers_restore_without_uploading() {
        for target in [
            Target::ActiveBirthdays,
            Target::Calendar,
            Target::Tasks,
            Target::AddressBook,
        ] {
            let mut fake = Fake::default();
            fake.restore = crate::restore::tests::Store::new(1);
            let writable = matches!(target, Target::ActiveBirthdays);
            let report = sync(plan(target, writable), &mut fake).unwrap();
            assert_eq!(report.outcome, Outcome::Skipped);
            assert_eq!(report.discarded, 1);
            assert_eq!(fake.events, ["restore", "post"]);
        }
    }

    #[test]
    fn blocked_rows_are_excluded_from_restore_and_force_replay() {
        let mut fake = Fake::new(vec![page(&[("0", "new")], Some("end"), true)]);
        fake.restore = crate::restore::tests::Store::new(2);
        let mut retry = plan(Target::AddressBook, false);
        retry.blocked.insert("0".into());
        let report = sync(retry, &mut fake).unwrap();
        assert_eq!(report.outcome, Outcome::Complete);
        assert_eq!(report.discarded, 1);
        assert_eq!(&fake.events[..2], ["restore", "fetch start"]);
    }

    #[test]
    fn failed_replay_suppresses_discard_notification() {
        let mut fake = Fake::new(vec![page(&[], Some("end"), true)]);
        fake.restore = crate::restore::tests::Store::new(1);
        let mut retry = plan(Target::Calendar, false);
        retry.blocked.insert("absent".into());
        let report = sync(retry, &mut fake).unwrap();
        assert_eq!(report.outcome, Outcome::Unresolved(1));
        assert_eq!(report.discarded, 0);
    }

    #[test]
    fn cancelled_before_any_local_or_remote_work() {
        let mut fake = Fake::default();
        fake.cancel_at = 1;
        assert_eq!(sync(plan(Target::Tasks, true), &mut fake), Err("cancelled"));
        assert!(fake.events.is_empty());
    }

    #[test]
    fn same_page_repeated_uid_uses_each_exact_revision() {
        let rows = [("a", "first"), ("a", "second")];
        let mut fake = Fake::new(vec![page(&rows, Some("end"), true)]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Complete));
        assert_eq!(&fake.events[1..3], ["persist a first", "persist a second"]);
    }

    impl Destination for Fake {
        type Error = &'static str;

        fn check_run(&mut self) -> Result<(), Self::Error> {
            self.checks += 1;
            if self.checks == self.cancel_at {
                return Err("cancelled");
            }
            Ok(())
        }

        fn local<'a>(&'a mut self, item: &'a Item<'_>) -> Result<Local<'a>, Self::Error> {
            let mut local = Local::default();
            if let Some(run) = &self.accepted {
                local.pending_upload_etag =
                    run.pending_etag(&mut self.upload, item.uid, item.etag)?;
            }
            Ok(local)
        }

        fn apply(
            &mut self,
            item: &Item<'_>,
            _: Action,
        ) -> Result<Applied<Self::Error>, Self::Error> {
            if self.malformed == Some(item.uid) {
                return Ok(Applied::Invalid("malformed"));
            }
            let page = self.page.as_ref().expect("a fetched page");
            let row = page
                .rows
                .iter()
                .find(|(uid, body)| *uid == item.uid && *body == item.etag);
            let (uid, body) = row.expect("an item of the current page");
            self.events.push(format!("persist {uid} {body}"));
            Ok(Applied::Persisted)
        }

        fn mark_failure(&mut self, uid: &str) -> Result<(), Self::Error> {
            self.events.push(format!("failed {uid}"));
            Ok(())
        }

        fn save_cursor(&mut self, cursor: &str) -> Result<(), Self::Error> {
            self.events.push(format!("save {cursor}"));
            Ok(())
        }

        fn post_process(&mut self) -> Result<(), Self::Error> {
            self.events.push("post".into());
            Ok(())
        }

        fn complete(&mut self, cursor: Option<&str>) -> Result<(), Self::Error> {
            self.events
                .push(format!("complete {}", cursor.unwrap_or("none")));
            Ok(())
        }

        fn clear_failure(&mut self, uid: &str) -> Result<(), Self::Error> {
            self.events.push(format!("clear {uid}"));
            Ok(())
        }
    }

    impl Source for Fake {
        type Page = FakePage;

        fn fetch(&mut self, cursor: Option<&str>) -> Result<Rc<FakePage>, Self::Error> {
            self.events
                .push(format!("fetch {}", cursor.unwrap_or("start")));
            let page = Rc::new(self.pages.pop_front().ok_or("offline")?);
            self.page = Some(Rc::clone(&page));
            Ok(page)
        }
    }

    fn listing(rebuild: bool, failed: &[&str]) -> Listing {
        Listing::new(
            Collection::Calendar,
            Some("old".into()),
            rebuild,
            failed.iter().map(|uid| uid.to_string()).collect(),
        )
    }

    fn page(
        rows: &[(&'static str, &'static str)],
        cursor: Option<&'static str>,
        done: bool,
    ) -> FakePage {
        FakePage {
            rows: rows.to_vec(),
            cursor,
            done,
        }
    }

    #[test]
    fn pages_follow_the_returned_cursor_and_apply_their_own_payload() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("mid"), false),
            page(&[("a", "two")], Some("end"), true),
        ]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Complete));
        assert_eq!(
            fake.events,
            [
                "fetch old",
                "persist a one",
                "save mid",
                "fetch mid",
                "persist a two",
                "save end",
                "post",
                "complete end"
            ]
        );
    }

    #[test]
    fn cancellation_stops_at_every_boundary() {
        let all = [
            "fetch old",
            "persist a one",
            "save end",
            "post",
            "complete end",
        ];
        // Before and after the fetch, before the item, before the checkpoint,
        // before finalizing and before certifying.
        for (check, reached) in [(1, 0), (2, 1), (3, 1), (4, 2), (5, 3), (6, 4)] {
            let mut fake = Fake::new(vec![page(&[("a", "one")], Some("end"), true)]);
            fake.cancel_at = check;
            let result = run(listing(false, &[]), Some("new"), &mut fake);
            assert_eq!(result, Err("cancelled"), "check {check}");
            assert_eq!(fake.events, &all[..reached], "check {check}");
        }
    }

    #[test]
    fn cancellation_between_pages_sends_no_further_request() {
        let mut fake = Fake::new(vec![
            page(&[], Some("mid"), false),
            page(&[], Some("end"), true),
        ]);
        // An empty first page checks before and after its fetch and before its checkpoint.
        fake.cancel_at = 4;
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Err("cancelled"));
        assert_eq!(fake.events, ["fetch old", "save mid"]);
    }

    #[test]
    fn failed_fetch_keeps_the_last_checkpoint_and_does_not_finalize() {
        let mut fake = Fake::new(vec![page(&[("a", "one")], Some("mid"), false)]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Err("offline"));
        assert_eq!(
            fake.events,
            ["fetch old", "persist a one", "save mid", "fetch mid"]
        );
    }

    #[test]
    fn unchanged_token_post_processes_without_a_request_or_certification() {
        let mut fake = Fake::default();
        let result = run(listing(false, &[]), Some("old"), &mut fake);
        assert_eq!(result, Ok(Outcome::Skipped));
        assert_eq!(fake.events, ["post"]);
    }

    #[test]
    fn reaching_the_collection_token_before_a_done_page_does_not_certify() {
        let mut fake = Fake::new(vec![page(&[], Some("new"), false)]);
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Skipped));
        assert_eq!(fake.events, ["fetch old", "save new", "post"]);
    }

    #[test]
    fn retry_lists_from_the_start_and_saves_its_cursor_last() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("old"), false),
            page(&[], Some("end"), true),
        ]);
        let result = run(listing(false, &["a"]), Some("old"), &mut fake);
        assert_eq!(result, Ok(Outcome::Complete));
        assert_eq!(
            fake.events,
            [
                "fetch start",
                "persist a one",
                "fetch old",
                "post",
                "complete end",
                "save end",
                "clear a"
            ]
        );
    }

    #[test]
    fn malformed_item_lets_later_pages_apply_but_blocks_certification() {
        let mut fake = Fake::new(vec![
            page(&[("a", "one")], Some("mid"), false),
            page(&[("b", "two")], Some("end"), true),
        ]);
        fake.malformed = Some("a");
        let result = run(listing(false, &[]), Some("new"), &mut fake);
        assert_eq!(result, Ok(Outcome::Unresolved(1)));
        assert_eq!(
            fake.events,
            ["fetch old", "failed a", "fetch mid", "persist b two"]
        );
    }

    #[test]
    fn stalled_listing_stops_requesting_and_does_not_finalize() {
        for (cursor, saved) in [(None, None), (Some("old"), Some("save old"))] {
            let mut fake = Fake::new(vec![
                page(&[], cursor, false),
                page(&[], Some("end"), true),
            ]);
            let result = run(listing(false, &[]), Some("new"), &mut fake);
            assert_eq!(result, Ok(Outcome::Stalled));
            let expected: Vec<_> = ["fetch old"].into_iter().chain(saved).collect();
            assert_eq!(fake.events, expected);
        }
    }
}
