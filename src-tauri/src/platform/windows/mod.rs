pub(super) mod image_menu;

pub(super) fn shell_open(target: &str) -> Result<(), String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let value: Vec<_> = target.encode_utf16().chain([0]).collect();
    // SAFETY: value remains NUL-terminated and alive until ShellExecuteW returns.
    let status = unsafe {
        ShellExecuteW(
            null_mut(),
            null(),
            value.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if status as usize <= 32 {
        return Err(format!("ShellExecuteW: {}", status as usize));
    }
    Ok(())
}
