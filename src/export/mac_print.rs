use objc2::{msg_send, rc::Retained, MainThreadMarker};
use objc2_foundation::{NSData, NSObject, NSSize};

#[derive(serde::Deserialize)]
pub struct PaperSize {
    width: f64,
    height: f64,
}

fn print_info(
    size: PaperSize,
    landscape: bool,
) -> Result<Retained<objc2_app_kit::NSPrintInfo>, String> {
    use objc2_app_kit::{NSPaperOrientation, NSPrintInfo};
    use objc2_foundation::NSCopying;
    // Electron uses microns in portrait order. AppKit uses points.
    let points = |microns: f64| microns / 25400.0 * 72.0;
    let (w, h) = (points(size.width), points(size.height));
    if !(w > 0.0 && w <= h && h.is_finite()) {
        return Err("Invalid paper dimensions".into());
    }
    let info = NSPrintInfo::sharedPrintInfo().copy();
    info.setPaperSize(NSSize::new(w, h));
    info.setOrientation(if landscape {
        NSPaperOrientation::Landscape
    } else {
        NSPaperOrientation::Portrait
    });
    info.setScalingFactor(1.0);
    info.setTopMargin(0.0);
    info.setBottomMargin(0.0);
    info.setLeftMargin(0.0);
    info.setRightMargin(0.0);
    Ok(info)
}

#[link(name = "PDFKit", kind = "framework")]
extern "C" {}

pub fn show(
    owner: &objc2_app_kit::NSWindow,
    bytes: &[u8],
    (size, landscape): (PaperSize, bool),
) -> Result<(), String> {
    MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
    let info = print_info(size, landscape)?;
    // PDFDocument creates an AppKit operation for the already paginated sheets.
    // PDFKit's kPDFPrintPageScaleToFit is NSInteger 1. Keep the editor's orientation.
    unsafe {
        let allocated: objc2::rc::Allocated<NSObject> =
            msg_send![objc2::class!(PDFDocument), alloc];
        let document: Option<Retained<NSObject>> =
            msg_send![allocated, initWithData: &*NSData::with_bytes(bytes)];
        let document = document.ok_or("Invalid PDF")?;
        let job: Option<Retained<objc2_app_kit::NSPrintOperation>> = msg_send![&*document,
            printOperationForPrintInfo: &*info, scalingMode: 1isize, autoRotate: false];
        let job = job.ok_or("Unable to create print operation")?;
        job.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            owner,
            None,
            None,
            std::ptr::null_mut(),
        );
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn print_paper_uses_points_without_changing_shared_defaults() {
    use objc2_app_kit::{NSPaperOrientation, NSPrintInfo};
    let shared = NSPrintInfo::sharedPrintInfo();
    let original = (
        shared.paperSize(),
        shared.orientation(),
        shared.leftMargin(),
    );
    let letter = || PaperSize {
        width: 215900.0,
        height: 279400.0,
    };
    let wide = print_info(letter(), true).unwrap();
    assert_eq!(wide.orientation(), NSPaperOrientation::Landscape);
    assert_eq!(wide.paperSize(), NSSize::new(792.0, 612.0));
    assert_eq!(wide.scalingFactor(), 1.0);
    assert_eq!(
        [
            wide.topMargin(),
            wide.leftMargin(),
            wide.bottomMargin(),
            wide.rightMargin()
        ],
        [0.0; 4]
    );
    assert_eq!(
        print_info(letter(), false).unwrap().paperSize(),
        NSSize::new(612.0, 792.0)
    );
    assert_eq!(
        original,
        (
            shared.paperSize(),
            shared.orientation(),
            shared.leftMargin()
        )
    );
    assert!(print_info(
        PaperSize {
            width: 0.0,
            ..letter()
        },
        false
    )
    .is_err());
}
