use super::*;

const LIVE: Item<'static> = Item {
    uid: "a",
    etag: "v1",
    deleted: false,
};
const DELETED: Item<'static> = Item {
    deleted: true,
    ..LIVE
};
const OTHER: Item<'static> = Item { uid: "b", ..LIVE };

fn listing(collection: Collection, rebuild: bool, failed: &[&str]) -> Listing {
    Listing::new(
        collection,
        Some("old".into()),
        rebuild,
        failed.iter().map(|s| s.to_string()).collect(),
    )
}

fn pending() -> Local<'static> {
    Local {
        pending: true,
        ..Local::default()
    }
}

const APPLY: Option<Action> = Some(Action::Apply { may_reuse: false });

#[test]
fn replay_preserves_pending_edits_and_the_live_upload_base() {
    for kind in [Collection::Calendar, Collection::Tasks] {
        let normal = listing(kind, false, &[]);
        let replay = listing(kind, true, &[]);
        for item in [&LIVE, &DELETED] {
            assert_eq!(normal.action(item, pending()), APPLY);
            assert_eq!(normal.action(item, Local::default()), APPLY);
        }
        assert_eq!(replay.action(&DELETED, Local::default()), APPLY);
        assert_eq!(replay.action(&LIVE, pending()), Some(Action::KeepEdit));
        assert_eq!(replay.action(&DELETED, pending()), None);
    }
}

#[test]
fn contact_echo_protection_depends_on_access_and_revision() {
    for writable in [false, true] {
        let kind = Collection::AddressBook { writable };
        let normal = listing(kind, false, &[]);
        let replay = listing(kind, true, &[]);
        let echo = || Local {
            contact_etag: Some("v1"),
            ..pending()
        };
        let keep = if writable {
            Some(Action::KeepEdit)
        } else {
            APPLY
        };
        assert_eq!(normal.action(&LIVE, echo()), keep);
        assert_eq!(normal.action(&LIVE, pending()), APPLY);
        assert_eq!(normal.action(&DELETED, echo()), APPLY);
        assert_eq!(replay.action(&LIVE, pending()), keep);
        let retry = listing(kind, false, &["another"]);
        assert_eq!(retry.action(&LIVE, echo()), keep);
        assert_eq!(retry.action(&LIVE, pending()), keep);
        let deletion = if writable { None } else { APPLY };
        assert_eq!(replay.action(&DELETED, pending()), deletion);
    }
}

#[test]
fn only_the_still_pending_accepted_revision_skips_both_writes() {
    let run = listing(Collection::Calendar, false, &[]);
    let echo = || Local {
        pending_upload_etag: Some("v1"),
        ..Local::default()
    };
    assert_eq!(run.action(&LIVE, echo()), None);
    assert_eq!(run.action(&DELETED, echo()), None);
    let newer = Item { etag: "v2", ..LIVE };
    assert_eq!(run.action(&newer, echo()), APPLY);
    assert_eq!(run.action(&LIVE, Local::default()), APPLY);
}

#[test]
fn only_task_rebuilds_can_reuse_a_current_live_row() {
    let tasks = listing(Collection::Tasks, true, &[]);
    let reuse = Some(Action::Apply { may_reuse: true });
    assert_eq!(tasks.action(&LIVE, Local::default()), reuse);
    for kind in [Collection::Calendar, Collection::AddressBook { writable: true }] {
        let run = listing(kind, true, &[]);
        assert_eq!(run.action(&LIVE, Local::default()), APPLY);
    }
}

#[test]
fn calendar_reuse_is_limited_to_unblocked_live_items_on_retry_only() {
    let retry = listing(Collection::Calendar, false, &["b"]);
    let both = listing(Collection::Calendar, true, &["b"]);
    let reuse = Some(Action::Apply { may_reuse: true });
    assert_eq!(retry.action(&LIVE, Local::default()), reuse);
    assert_eq!(retry.action(&DELETED, Local::default()), APPLY);
    assert_eq!(retry.action(&OTHER, Local::default()), APPLY);
    assert_eq!(both.action(&LIVE, Local::default()), APPLY);
    assert_eq!(retry.action(&OTHER, pending()), None);
}

#[derive(Default)]
struct Fake {
    events: Vec<String>,
    fail_at: Option<&'static str>,
    malformed: Option<&'static str>,
    dirty: bool,
}

impl Fake {
    fn record(&mut self, event: String) -> Result<(), ()> {
        if self.fail_at == Some(event.as_str()) {
            return Err(());
        }
        self.events.push(event);
        Ok(())
    }
}

impl Destination for Fake {
    type Error = ();

    fn check_run(&mut self) -> Result<(), ()> {
        if self.fail_at == Some("after apply") && !self.events.is_empty() {
            return Err(());
        }
        Ok(())
    }

    fn local<'a>(&'a mut self, _: &'a Item<'_>) -> Result<Local<'a>, ()> {
        Ok(Local {
            pending: self.dirty,
            ..Local::default()
        })
    }

    fn apply(&mut self, item: &Item<'_>, _: Action) -> Result<Applied<()>, ()> {
        if self.malformed == Some(item.uid) {
            return Ok(Applied::Invalid(()));
        }
        self.record(format!("persist {}", item.uid))?;
        Ok(Applied::Persisted)
    }

    fn mark_failure(&mut self, uid: &str) -> Result<(), ()> {
        self.record(format!("failed {uid}"))
    }

    fn save_cursor(&mut self, cursor: &str) -> Result<(), ()> {
        self.record(format!("save {cursor}"))
    }

    fn post_process(&mut self) -> Result<(), ()> {
        self.record("post".into())
    }

    fn complete(&mut self, _: Option<&str>) -> Result<(), ()> {
        self.record("complete".into())
    }

    fn clear_failure(&mut self, uid: &str) -> Result<(), ()> {
        self.record(format!("clear {uid}"))
    }
}

fn more(progress: Progress) -> Listing {
    match progress {
        Progress::More(run) => run,
        _ => panic!("expected another request"),
    }
}

#[test]
fn interrupted_page_keeps_the_last_applied_checkpoint() {
    for fail_at in ["persist b", "after apply", "save end"] {
        let mut dest = Fake::default();
        let run = listing(Collection::Calendar, false, &[]);
        let run = more(run.before_fetch(Some("end"), &mut dest).unwrap());
        let first = run.apply_page(&[LIVE], Some("mid"), false, &mut dest);
        let run = more(first.unwrap());
        assert_eq!(dest.events, ["persist a", "save mid"]);
        assert_eq!(run.cursor(), Some("mid"));
        dest.events.clear();
        dest.fail_at = Some(fail_at);
        let page = run.apply_page(&[LIVE, OTHER], Some("end"), true, &mut dest);
        assert!(page.is_err());
        assert!(dest.events.iter().all(|e| e.starts_with("persist ")));
    }
}

#[test]
fn replay_fetches_through_matching_ctag_and_defers_retry_checkpoint() {
    let mut dest = Fake::default();
    let run = listing(Collection::Calendar, false, &["a"]);
    assert_eq!(run.cursor(), None);
    let first = run.apply_page(&[LIVE], Some("old"), false, &mut dest);
    let run = more(first.unwrap());
    let run = more(run.before_fetch(Some("old"), &mut dest).unwrap());
    assert_eq!(dest.events, ["persist a"]);
    let last = run.apply_page(&[], Some("end"), true, &mut dest);
    assert!(matches!(last, Ok(Progress::Complete)));
    assert_eq!(
        dest.events,
        ["persist a", "post", "complete", "save end", "clear a"]
    );
}

#[test]
fn failed_certification_or_save_retains_retry_obligation() {
    for fail_at in ["post", "complete", "save end"] {
        let mut dest = Fake {
            fail_at: Some(fail_at),
            ..Fake::default()
        };
        let run = listing(Collection::Calendar, true, &["a"]);
        let page = run.apply_page(&[LIVE], Some("end"), true, &mut dest);
        assert!(page.is_err());
        match fail_at {
            "post" => assert_eq!(dest.events, ["persist a"]),
            "complete" => assert_eq!(dest.events, ["persist a", "post"]),
            _ => assert_eq!(dest.events, ["persist a", "post", "complete"]),
        }
    }
}

#[test]
fn missing_or_dirty_blocked_item_stays_unresolved() {
    for dirty in [false, true] {
        let mut dest = Fake {
            dirty,
            ..Fake::default()
        };
        let run = listing(Collection::Calendar, false, &["a"]);
        let items: &[Item<'_>] = if dirty { &[DELETED] } else { &[] };
        let page = run.apply_page(items, Some("end"), true, &mut dest);
        assert!(matches!(page, Ok(Progress::Unresolved(1))));
        assert!(dest.events.is_empty());
    }
}

#[test]
fn bad_item_does_not_starve_later_items_or_allow_checkpoint() {
    let mut dest = Fake {
        malformed: Some("a"),
        ..Fake::default()
    };
    let run = listing(Collection::Calendar, false, &[]);
    let first = run.apply_page(&[LIVE], Some("mid"), false, &mut dest);
    let run = more(first.unwrap());
    let last = run.apply_page(&[OTHER], Some("end"), true, &mut dest);
    assert!(matches!(last, Ok(Progress::Unresolved(1))));
    assert_eq!(dest.events, ["failed a", "persist b"]);
}

#[test]
fn unresolved_count_includes_each_distinct_missing_failure() {
    let mut dest = Fake::default();
    let run = listing(Collection::Calendar, false, &["a", "b", "a"]);
    let page = run.apply_page(&[], Some("end"), true, &mut dest);
    assert!(matches!(page, Ok(Progress::Unresolved(2))));
    assert!(dest.events.is_empty());
}

#[test]
fn partial_retry_clears_only_recovered_failures() {
    let mut dest = Fake::default();
    let run = listing(Collection::Calendar, false, &["a", "b"]);
    let page = run.apply_page(&[OTHER], None, true, &mut dest);
    assert!(matches!(page, Ok(Progress::Unresolved(1))));
    assert_eq!(dest.events, ["persist b", "clear b"]);
}

#[test]
fn done_accepts_missing_or_repeated_cursor_even_at_limit() {
    for token in [None, Some("old")] {
        let mut dest = Fake::default();
        let mut run = listing(Collection::Tasks, false, &[]);
        run.pages = MAX_ITEM_PAGES - 1;
        let page = run.apply_page(&[], token, true, &mut dest);
        assert!(matches!(page, Ok(Progress::Complete)));
        if token.is_some() {
            assert_eq!(dest.events, ["save old", "post", "complete"]);
        } else {
            assert_eq!(dest.events, ["post", "complete"]);
        }
    }
}

#[test]
fn missing_cyclic_and_excess_pages_stop_after_checkpoint() {
    for token in [None, Some("old"), Some("mid"), Some("limit")] {
        let mut dest = Fake::default();
        let run = listing(Collection::Calendar, false, &[]);
        let first = run.apply_page(&[], Some("mid"), false, &mut dest);
        let mut run = more(first.unwrap());
        if token == Some("limit") {
            run.pages = MAX_ITEM_PAGES - 1;
        }
        let page = run.apply_page(&[], token, false, &mut dest);
        assert!(matches!(page, Ok(Progress::Stalled)));
        let mut expected = vec!["save mid".to_string()];
        if let Some(value) = token {
            expected.push(format!("save {value}"));
        }
        assert_eq!(dest.events, expected);
    }
}

#[test]
fn rebuild_without_failed_items_checkpoints_before_certifying() {
    let run = listing(Collection::Calendar, true, &[]);
    assert_eq!(run.cursor(), None);
    let mut dest = Fake::default();
    let run = more(run.before_fetch(None, &mut dest).unwrap());
    let page = run.apply_page(&[DELETED], Some("end"), true, &mut dest);
    assert!(matches!(page, Ok(Progress::Complete)));
    assert_eq!(dest.events, ["persist a", "save end", "post", "complete"]);
}

#[test]
fn skipped_fetch_retries_post_processing_without_certifying() {
    let kind = Collection::AddressBook { writable: true };
    let mut dest = Fake {
        fail_at: Some("post"),
        ..Fake::default()
    };
    let run = listing(kind, false, &[]);
    let page = run.apply_page(&[LIVE], Some("end"), true, &mut dest);
    assert!(page.is_err());
    assert_eq!(dest.events, ["persist a", "save end"]);

    dest.fail_at = None;
    let next = Listing::new(kind, Some("end".into()), false, HashSet::new());
    let result = next.before_fetch(Some("end"), &mut dest);
    assert!(matches!(result, Ok(Progress::Skipped)));
    assert_eq!(dest.events, ["persist a", "save end", "post"]);
}

#[test]
fn skipped_fetch_reports_unresolved_items_from_the_previous_page() {
    let mut dest = Fake {
        malformed: Some("a"),
        ..Fake::default()
    };
    let run = listing(Collection::Calendar, false, &[]);
    let first = run.apply_page(&[LIVE], Some("mid"), false, &mut dest);
    let result = more(first.unwrap()).before_fetch(Some("mid"), &mut dest);
    assert!(matches!(result, Ok(Progress::Unresolved(1))));
    assert_eq!(dest.events, ["failed a"]);
}

#[test]
fn invalid_task_aborts_before_marking_or_applying_later_items() {
    let mut dest = Fake {
        malformed: Some("a"),
        ..Fake::default()
    };
    let run = listing(Collection::Tasks, false, &[]);
    let page = run.apply_page(&[LIVE, OTHER], Some("end"), true, &mut dest);
    assert!(page.is_err());
    assert!(dest.events.is_empty());
}
