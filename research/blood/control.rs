// Same WKWebView adapter, output limit and write policy as the Blood experiment.
use std::{
    env, fs,
    io::{self, Write},
    process::ExitCode,
};

extern "C" {
    fn render_svg(input: *const u8, n: usize, output: *mut u8, cap: usize) -> u64;
}

fn main() -> io::Result<ExitCode> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 2 || !args[0].ends_with(".drawio") || !args[1].ends_with(".svg") {
        return Ok(ExitCode::from(2));
    }
    let data = fs::read(&args[0])?;
    let mut buf = vec![0u8; 4194304];
    // SAFETY: render_svg copies the input and fills at most cap bytes synchronously.
    let n = unsafe { render_svg(data.as_ptr(), data.len(), buf.as_mut_ptr(), buf.len()) } as usize;
    if n == 0 || n > buf.len() {
        return Ok(ExitCode::FAILURE);
    }
    let mut out = fs::File::create_new(&args[1])?;
    out.write_all(&buf[..n])?;
    out.sync_all()?;
    Ok(ExitCode::SUCCESS)
}
