// Measure the first visible document-sized window. This does not measure editor readiness.
import Foundation
import AppKit
import CoreGraphics

let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: dir) }
let file = dir.appendingPathComponent("benchmark.drawio")
try "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/></root></mxGraphModel>".write(to: file, atomically: true, encoding: .utf8)
func sample(_ path: String) throws {
    let app = Process()
    app.executableURL = URL(fileURLWithPath: path)
    app.arguments = [file.path]
    app.standardError = FileHandle.nullDevice
    let start = ProcessInfo.processInfo.systemUptime
    try app.run()
    defer {
        if app.isRunning {
            NSRunningApplication(processIdentifier: app.processIdentifier)?.terminate()
            for _ in 0..<60 where app.isRunning { Thread.sleep(forTimeInterval: 0.05) }
            if app.isRunning { fatalError("Benchmark window did not close. Stop before launching another copy.") }
        }
    }
    while app.isRunning && ProcessInfo.processInfo.systemUptime - start < 12 {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for window in windows where window["kCGWindowOwnerPID"] as? Int32 == app.processIdentifier {
            guard let bounds = window["kCGWindowBounds"] as? [String: Double],
                  let width = bounds["Width"], let height = bounds["Height"], width > 500, height > 300 else { continue }
            let elapsed = Int((ProcessInfo.processInfo.systemUptime - start)*1000)
            Thread.sleep(forTimeInterval: 3)
            let ps = Process()
            ps.executableURL = URL(fileURLWithPath: "/bin/ps")
            ps.arguments = ["-p",String(app.processIdentifier),"-o","rss="]
            let pipe = Pipe()
            ps.standardOutput = pipe
            try ps.run()
            ps.waitUntilExit()
            let rss = String(decoding:pipe.fileHandleForReading.readDataToEndOfFile(), as:UTF8.self)
            print(path,elapsed,"ms",width,height,"RSS KiB",rss)
            return
        }
        Thread.sleep(forTimeInterval: 0.01)
    }
    throw CocoaError(.fileReadUnknown)
}
for _ in 1...3 {
    for path in CommandLine.arguments.dropFirst() { try sample(path) }
}
