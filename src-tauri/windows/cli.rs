// Use a console subsystem entry point so cmd.exe waits for exports and MCP owns its stdio.
use std::{
    env, io,
    process::{Command, ExitCode},
};
fn main() -> io::Result<ExitCode> {
    let exe = env::current_exe()?;
    let program = exe
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(exe.file_name().unwrap());
    let status = Command::new(program)
        .args(env::args_os().skip(1))
        .status()?;
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}
