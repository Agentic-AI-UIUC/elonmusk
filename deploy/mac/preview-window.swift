import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox

private let previewBundle = "com.apple.SafariTechnologyPreview"
private struct PreviewWindow: Codable { let id: UInt32; let pid: Int32 }
private struct CaptureFailure: Error {}

private func windows(marker: String? = nil) -> [PreviewWindow] {
    let pids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: previewBundle).map(\.processIdentifier))
    guard !pids.isEmpty,
          let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return rows.compactMap { row in
        guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber,
              pids.contains(owner.int32Value),
              (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let id = row[kCGWindowNumber as String] as? NSNumber,
              let bounds = row[kCGWindowBounds as String] as? [String: NSNumber],
              (bounds["Width"]?.intValue ?? 0) > 320,
              (bounds["Height"]?.intValue ?? 0) > 220 else { return nil }
        if let marker, !(row[kCGWindowName as String] as? String ?? "").contains(marker) { return nil }
        return PreviewWindow(id: id.uint32Value, pid: owner.int32Value)
    }
}

private func encoded(_ frame: CGImage, _ type: UTType, _ quality: Double = 0.75) throws -> Data {
    let data = NSMutableData()
    guard let writer = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { throw CaptureFailure() }
    let options = type == .jpeg ? [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary : nil
    CGImageDestinationAddImage(writer, frame, options)
    guard CGImageDestinationFinalize(writer) else { throw CaptureFailure() }
    return data as Data
}
private func output(_ frame: CGImage, _ type: UTType, _ quality: Double = 0.75) throws {
    try FileHandle.standardOutput.write(contentsOf: encoded(frame, type, quality))
}

private func target(_ id: UInt32, _ pid: Int32) async throws -> SCWindow {
    guard CGPreflightScreenCaptureAccess(), windows().contains(where: { $0.id == id && $0.pid == pid }) else { throw CaptureFailure() }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let found = content.windows.first(where: {
        $0.windowID == id && $0.owningApplication?.processID == pid && $0.owningApplication?.bundleIdentifier == previewBundle
    }) else { throw CaptureFailure() }
    return found
}

private func configuration(_ filter: SCContentFilter, _ maxSide: Double) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let rect = filter.contentRect
    let scale = min(Double(filter.pointPixelScale), maxSide / Double(max(rect.width, rect.height)))
    // Even sizes: the replay is H.264.
    config.width = max(2, Int(rect.width * scale) / 2 * 2)
    config.height = max(2, Int(rect.height * scale) / 2 * 2)
    config.capturesAudio = false
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    return config
}

// The window as a feed: a 4-byte big-endian length, then a JPEG, each time the window changes. It ends when the window
// closes or the reader goes away.
private final class Feed: NSObject, SCStreamOutput, SCStreamDelegate {
    private let quality: Double
    init(quality: Double) { self.quality = quality }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pixels = sample.imageBuffer else { return }
        var frame: CGImage?
        VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &frame)
        guard let frame, let jpeg = try? encoded(frame, .jpeg, quality) else { return }
        var size = UInt32(jpeg.count).bigEndian
        do { try FileHandle.standardOutput.write(contentsOf: Data(bytes: &size, count: 4) + jpeg) } catch { Task { try? await stream.stopCapture(); exit(0) } }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { exit(5) }
}

@main struct PreviewWindowTool {
    static func main() async {
        signal(SIGPIPE, SIG_IGN) // a reader that leaves is an error to handle, not the end of the process
        signal(SIGHUP, SIG_IGN)
        do {
            let args = Array(CommandLine.arguments.dropFirst())
            if args == ["list"] || (args.count == 2 && args[0] == "find" && args[1].hasPrefix("Elon Preview ")) {
                try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(windows(marker: args.count == 2 ? args[1] : nil)))
                return
            }
            if args.first == "jpeg", args.count == 4 || args.count == 8,
               let maxW = Int(args[1]), let maxH = Int(args[2]), let quality = Double(args[3]),
               (8...2000).contains(maxW), (8...1600).contains(maxH), (0.05...1.0).contains(quality) {
                let data = FileHandle.standardInput.readDataToEndOfFile()
                guard data.count < 16 * 1024 * 1024,
                      let src = CGImageSourceCreateWithData(data as CFData, nil),
                      var frame = CGImageSourceCreateImageAtIndex(src, 0, nil) else { throw CaptureFailure() }
                if args.count == 8 {
                    let v = args[4...7].compactMap(Int.init)
                    guard v.count == 4, v[0] >= 0, v[1] >= 0, v[2] > 0, v[3] > 0,
                          let crop = frame.cropping(to: CGRect(x: v[0], y: v[1], width: v[2], height: v[3])) else { throw CaptureFailure() }
                    frame = crop
                }
                let size = min(1, Double(maxW) / Double(frame.width), Double(maxH) / Double(frame.height))
                let w = max(1, Int(Double(frame.width) * size)), h = max(1, Int(Double(frame.height) * size))
                guard let draw = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw CaptureFailure() }
                draw.interpolationQuality = .high
                draw.draw(frame, in: CGRect(x: 0, y: 0, width: w, height: h))
                guard let jpg = draw.makeImage() else { throw CaptureFailure() }
                try output(jpg, .jpeg, quality)
                return
            }
            if args.count == 6, args[0] == "stream", let id = UInt32(args[1]), let pid = Int32(args[2]),
               let fps = Int32(args[3]), let side = Double(args[4]), let quality = Double(args[5]),
               (1...15).contains(fps), (320...2000).contains(side), (0.05...1.0).contains(quality) {
                let filter = SCContentFilter(desktopIndependentWindow: try await target(id, pid))
                let config = configuration(filter, side)
                config.minimumFrameInterval = CMTime(value: 1, timescale: fps)
                config.queueDepth = 4
                let feed = Feed(quality: quality)
                let stream = SCStream(filter: filter, configuration: config, delegate: feed)
                try stream.addStreamOutput(feed, type: .screen, sampleHandlerQueue: DispatchQueue(label: "feed"))
                try await stream.startCapture()
                // The SSH channel closing is the only stop signal. Stop the capture before leaving: quitting mid-stream left
                // the next screenshot hanging.
                await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                    DispatchQueue.global().async {
                        while !FileHandle.standardInput.availableData.isEmpty {}
                        done.resume()
                    }
                }
                try? await stream.stopCapture()
                exit(0)
            }
            guard args.count == 3, args[0] == "capture", let id = UInt32(args[1]), let pid = Int32(args[2]) else { throw CaptureFailure() }
            let filter = SCContentFilter(desktopIndependentWindow: try await target(id, pid))
            let frame = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration(filter, 1600))
            try output(frame, .png)
        } catch {
            FileHandle.standardError.write(Data("Preview window capture or image conversion unavailable.\n".utf8))
            exit(4)
        }
    }
}
