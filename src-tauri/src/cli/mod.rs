#[path = "../../../src/cli/plan.rs"]
mod plan;

#[cfg(windows)]
use crate::document::storage::windows_file;
pub use plan::{diagram_path, mark, Args};
use plan::{extension, Batch, Job};
use std::{sync::Mutex, time::Duration};
use tauri::{Manager, WebviewWindow};

impl Job {
    fn native_diagram(&self) -> bool {
        matches!(extension(&self.input).as_str(), "drawio" | "dio" | "xml")
    }
}

struct Session {
    plan: Batch,
    index: usize,
    window_index: usize,
    failed: bool,
}

type Work = Mutex<Session>;
#[tauri::command]
fn cli_job(
    window: WebviewWindow,
    job_id: usize,
    state: tauri::State<Work>,
) -> Result<serde_json::Value, String> {
    let batch = state.lock().unwrap();
    if !batch.current(window.label(), job_id) {
        return Err("Expired job".into());
    }
    batch
        .plan
        .queue
        .front()
        .ok_or("No job")?
        .request(&batch.plan.args)
}
#[tauri::command]
async fn cli_done(
    window: WebviewWindow,
    job_id: usize,
    data: Option<String>,
    error: Option<String>,
    profile: Option<serde_json::Value>,
) -> Option<usize> {
    if let Some(p) = profile {
        if std::env::var_os("DRAWIO_PROFILE").is_some() {
            eprintln!("SVG_TIMING {p}");
        }
    }
    finish(
        window.app_handle(),
        window.label(),
        job_id,
        data.ok_or_else(|| error.unwrap_or_else(|| "No output".into())),
    )
}
#[derive(Debug, PartialEq)]
enum Advance {
    Ignore,
    Reuse(usize),
    Restart,
}

impl Session {
    fn new(plan: Batch) -> Self {
        Self {
            plan,
            index: 0,
            window_index: 0,
            failed: false,
        }
    }

    fn current(&self, label: &str, id: usize) -> bool {
        id == self.index
            && label == format!("cli-{}", self.window_index)
            && !self.plan.queue.is_empty()
    }

    fn complete(&mut self, label: &str, id: usize, result: Result<String, String>) -> Advance {
        // Both delayed IPC and timers can outlive a job in a reused window.
        if !self.current(label, id) {
            return Advance::Ignore;
        }
        let job = self.plan.queue.pop_front().unwrap();
        self.index += 1;
        let reuse =
            match result.and_then(|s| job.write(s, &self.plan.args).map_err(|e| e.to_string())) {
                Ok(output) => {
                    println!("{} -> {}", job.input.display(), output.display());
                    self.plan.args.options.format == "svg"
                        && job.native_diagram()
                        && self.plan.queue.front().is_some_and(Job::native_diagram)
                }
                Err(e) => {
                    eprintln!("{}: {e}", job.input.display());
                    self.failed = true;
                    false
                }
            };
        mark("written");
        if reuse {
            Advance::Reuse(self.index)
        } else {
            self.window_index = self.index;
            Advance::Restart
        }
    }
}

fn finish(
    app: &tauri::AppHandle,
    label: &str,
    job_id: usize,
    result: Result<String, String>,
) -> Option<usize> {
    let state = app.state::<Work>();
    let mut batch = state.lock().unwrap();
    match batch.complete(label, job_id, result) {
        Advance::Ignore => return None,
        Advance::Reuse(next) => {
            arm_timeout(app, label, next, batch.plan.args.timeout);
            return Some(next);
        }
        Advance::Restart => {}
    }
    drop(batch);
    start(app);
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.destroy();
    }
    None
}
fn start(app: &tauri::AppHandle) {
    let state = app.state::<Work>();
    let batch = state.lock().unwrap();
    let timeout = batch.plan.args.timeout;
    let index = batch.index;
    let label = format!("cli-{index}");
    let code = batch.failed as i32;
    let done = batch.plan.queue.is_empty();
    let svg = batch.plan.args.options.format == "svg";
    drop(batch);
    if done {
        app.exit(code);
        return;
    }
    let mut config = app.config().app.windows[0].clone();
    config.visible = false;
    config.focus = false;
    config.label = label.clone();
    mark("building");
    let init = if std::env::var_os("DRAWIO_PROFILE").is_some() {
        "window.desktopCli=true;window.cliProfile={init:Date.now()}"
    } else {
        "window.desktopCli=true"
    };
    let init = format!("{init};window.cliSvg={svg};window.cliJobId={index}");
    let built = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|b| b.initialization_script(init).build());
    mark("built");
    if let Err(e) = built {
        eprintln!("{e}");
        app.exit(1);
        return;
    }
    arm_timeout(app, &label, index, timeout);
}
fn arm_timeout(app: &tauri::AppHandle, label: &str, index: usize, timeout: u64) {
    if timeout > 0 {
        let label = label.to_owned();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(timeout)).await;
            finish(&app, &label, index, Err("Export timed out".into()));
        });
    }
}
pub fn run(
    args: Args,
    context: tauri::Context<tauri::Wry>,
) -> Result<(), Box<dyn std::error::Error>> {
    mark("context");
    let batch = Session::new(Batch::plan(args)?);
    if batch.plan.queue.is_empty() {
        return Ok(());
    }
    tauri::Builder::default()
        .manage(Mutex::new(batch))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cli_job,
            cli_done,
            super::export::local_fonts,
            super::export::capture_pdf,
            super::report
        ])
        .run(context)?;
    Ok(())
}
#[cfg(test)]
mod tests;
