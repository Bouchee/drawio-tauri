import Cocoa
import ScreenCaptureKit
@main struct Snap {
    static func main() async throws {
        _ = NSApplication.shared
        let id = UInt32(CommandLine.arguments[1])!
        let items = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let window=items.windows.first(where:{$0.windowID==id}) else {exit(1)}
        let filter=SCContentFilter(desktopIndependentWindow:window)
        let cfg=SCStreamConfiguration()
        cfg.width=Int(window.frame.width)
        cfg.height=Int(window.frame.height)
        cfg.showsCursor=false
        cfg.ignoreShadowsSingleWindow=true
        let image=try await SCScreenshotManager.captureImage(contentFilter:filter,configuration:cfg)
        let png=NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:])!
        try png.write(to:URL(fileURLWithPath:CommandLine.arguments[2]))
    }
}
