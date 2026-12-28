use super::*;
use clap::Parser;
use std::fs;

#[test]
fn callbacks_cannot_complete_another_job_in_a_reused_window() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("input");
    fs::create_dir(&input).unwrap();
    for name in ["a.drawio", "b.drawio", "c.drawio"] {
        fs::write(input.join(name), name).unwrap();
    }
    let output = dir.path().join("out");
    let args = Args::try_parse_from([
        "app",
        "-x",
        "-f",
        "svg",
        "-o",
        output.to_str().unwrap(),
        input.to_str().unwrap(),
    ])
    .unwrap();
    let mut batch = Session::new(Batch::plan(args).unwrap());
    assert_eq!(
        batch.complete("cli-0", 0, Ok("first".into())),
        Advance::Reuse(1)
    );
    assert_eq!(
        batch.complete("cli-0", 0, Ok("duplicate".into())),
        Advance::Ignore
    );
    assert_eq!(
        batch.complete("cli-0", 0, Err("late timeout".into())),
        Advance::Ignore
    );
    assert!(!batch.failed);
    assert_eq!(batch.plan.queue.len(), 2);
    assert_eq!(
        batch.complete("cli-0", 1, Err("timeout".into())),
        Advance::Restart
    );
    assert!(batch.failed);
    assert_eq!(
        batch.complete("cli-0", 2, Ok("old window".into())),
        Advance::Ignore
    );
    assert_eq!(
        batch.complete("cli-2", 2, Ok("third".into())),
        Advance::Restart
    );
    assert_eq!(
        batch.complete("cli-3", 3, Ok("after exit".into())),
        Advance::Ignore
    );
    assert_eq!(fs::read(output.join("a.svg")).unwrap(), b"first");
    assert!(!output.join("b.svg").exists());
    assert_eq!(fs::read(output.join("c.svg")).unwrap(), b"third");
}
