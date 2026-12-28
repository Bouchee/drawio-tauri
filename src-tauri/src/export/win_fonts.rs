pub fn local_fonts() -> Result<Vec<String>, String> {
    use std::collections::BTreeSet;
    use windows_sys::Win32::Graphics::Gdi::*;
    unsafe extern "system" fn collect(
        font: *const LOGFONTW,
        _: *const TEXTMETRICW,
        _: u32,
        ctx: isize,
    ) -> i32 {
        // SAFETY: EnumFontFamiliesExW supplies LOGFONTW and calls synchronously.
        let face = unsafe { &(*font).lfFaceName };
        let names = unsafe { &mut *(ctx as *mut BTreeSet<String>) };
        let name = String::from_utf16_lossy(
            &face[..face.iter().position(|&n| n == 0).unwrap_or(face.len())],
        );
        if !name.starts_with('@') {
            names.insert(name);
        }
        1
    }
    let mut names = BTreeSet::<String>::new();
    let font = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..Default::default()
    };
    // SAFETY: use the screen DC only during this synchronous enumeration.
    unsafe {
        let dc = GetDC(std::ptr::null_mut());
        if dc.is_null() {
            return Err("GetDC failed".into());
        }
        EnumFontFamiliesExW(
            dc,
            &font,
            Some(collect),
            std::ptr::addr_of_mut!(names) as isize,
            0,
        );
        ReleaseDC(std::ptr::null_mut(), dc);
    }
    Ok(names.into_iter().collect())
}
