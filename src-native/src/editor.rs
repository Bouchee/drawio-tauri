//! The page decides whether a close request can proceed.
use crate::{diagnostic, ipc, open_view, shared_command, Result};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, Instant},
};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};

pub fn run(root: &Path, path: Option<PathBuf>) -> Result<ExitCode> {
    let mut files = crate::files::Files::new(path)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()?;
    let mut picking = false;
    let mut events = EventLoopBuilder::with_user_event().build();
    let window = WindowBuilder::new()
        .with_title("draw.io")
        .with_inner_size(tao::dpi::LogicalSize::new(1200, 800))
        .build(&events)?;
    let proxy = events.create_proxy();
    let view = open_view(&window, root, None, 0, &proxy)?;
    let reply = |id, result: std::result::Result<Value, String>| {
        let message = match result {
            Ok(value) => json!({"id":id,"result":value}),
            Err(error) => json!({"id":id,"error":error}),
        };
        ipc::send(&view, message, None)
    };
    diagnostic("native window visible");
    let mut deadline = Some(Instant::now() + Duration::from_secs(30));
    let mut last_id = 0;
    let mut outcome = None;

    let mut handle =
        |event: Event<'_, (usize, ipc::Message)>, deadline: &mut Option<Instant>| -> Result<bool> {
            match event {
                Event::WindowEvent {
                    event: WindowEvent::CloseRequested,
                    ..
                } => {
                    if picking {
                        return Ok(false);
                    }
                    diagnostic("native window close requested");
                    if deadline.is_some() {
                        return Ok(true);
                    }
                    ipc::send(&view, json!({"event":"close-requested"}), None)?;
                }
                Event::WindowEvent {
                    event: WindowEvent::Resized(size),
                    ..
                } => {
                    diagnostic(format_args!(
                        "native window resized {}x{}",
                        size.width, size.height
                    ));
                }
                Event::UserEvent((_, ipc::Message::Closed)) => {
                    return Err("Web content process terminated".into())
                }
                Event::UserEvent((_, ipc::Message::Picked(id, save, path))) => {
                    picking = false;
                    let entry = path.map(|path| files.select(path, save)).transpose();
                    reply(id, entry.map(|entry| json!(entry)))?;
                }
                Event::UserEvent((_, ipc::Message::Request(body))) => {
                    let Some((id, mut request)) = ipc::editor_request(&body, &mut last_id)? else {
                        return Ok(false);
                    };
                    let args = request["args"].take();
                    let mut close = false;
                    let result = match request["command"].as_str() {
                        Some("ready") => {
                            if deadline.take().is_some() {
                                diagnostic("native window ready");
                            }
                            Ok(files.ready())
                        }
                        Some("pick" | "close_editor") if picking => Err("mx:busy".into()),
                        Some("pick") if deadline.is_none() => {
                            match files.pick(args, &window, proxy.clone(), id, &runtime) {
                                Ok(()) => {
                                    picking = true;
                                    return Ok(false);
                                }
                                Err(e) => Err(e),
                            }
                        }
                        Some("set_title") => match args["title"].as_str() {
                            Some(title) if !title.contains('\0') => {
                                window.set_title(title);
                                Ok(Value::Null)
                            }
                            _ => Err("Invalid title".into()),
                        },
                        Some("close_editor") if deadline.is_none() => {
                            close = true;
                            Ok(Value::Null)
                        }
                        command if deadline.is_none() => {
                            files.command(command.unwrap_or_default(), args)
                        }
                        command => shared_command(command.unwrap_or_default(), &args),
                    };
                    reply(id, result)?;
                    return Ok(close);
                }
                _ => {}
            }
            Ok(false)
        };
    events.run_return(|event, _, flow| {
        if outcome.is_some() {
            return;
        }
        let result = if deadline.is_some_and(|t| Instant::now() >= t) {
            Err("Editor startup timed out".into())
        } else {
            handle(event, &mut deadline)
        };
        if matches!(result, Ok(false)) {
            *flow = deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        } else {
            outcome = Some(result.map(|_| ExitCode::SUCCESS));
            *flow = ControlFlow::Exit;
        }
    });
    runtime.shutdown_background();
    outcome.ok_or("Editor closed unexpectedly")?
}
