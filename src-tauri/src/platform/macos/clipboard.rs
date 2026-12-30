//! AppKit PNG writes shared by the two editor hosts.
use base64::{engine::general_purpose::STANDARD, Engine};
use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
use objc2_foundation::NSData;

pub(super) fn private() -> bool {
    cfg!(test)
        || (cfg!(debug_assertions) && std::env::var("DRAWIO_SMOKE_TEST").as_deref() == Ok("1"))
}

fn validate_png(bytes: &[u8]) -> Result<(), png::DecodingError> {
    // Verify the image before clearing the pasteboard. Keep only scanlines in memory.
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info()?;
    while reader.next_row()?.is_some() {}
    reader.finish()
}

pub(super) fn copy_png(data: &str) -> Result<Vec<u8>, String> {
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    validate_png(&bytes).map_err(|_| "Invalid PNG")?;
    let data = NSData::with_bytes(&bytes);
    // SAFETY: AppKit exports a non-null, immutable NSString constant.
    let kind = unsafe { NSPasteboardTypePNG };
    let write = |board: &NSPasteboard| {
        board.clearContents();
        board
            .setData_forType(Some(&data), kind)
            .then_some(())
            .ok_or("AppKit PNG copy failed")
    };
    if private() {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let result = write(&board).and_then(|_| board.dataForType(kind).ok_or("Missing PNG"));
        // SAFETY: The test retains the data and has finished with this private pasteboard.
        unsafe {
            let _: () = objc2::msg_send![&*board, releaseGlobally];
        }
        return Ok(result?.to_vec());
    }
    write(&NSPasteboard::generalPasteboard())?;
    Ok(Vec::new())
}

#[test]
fn png_round_trip_uses_a_private_pasteboard() {
    assert!(private());
    const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    assert!(copy_png("!").is_err());
    assert_eq!(copy_png("iVBORw0KGgo=").unwrap_err(), "Invalid PNG");
    let mut bytes = STANDARD.decode(PIXEL).unwrap();
    bytes[42] ^= 1;
    assert_eq!(
        copy_png(&STANDARD.encode(bytes)).unwrap_err(),
        "Invalid PNG"
    );
    assert_eq!(STANDARD.encode(copy_png(PIXEL).unwrap()), PIXEL);
}
