import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct MirrorWindow: Codable, Equatable {
    let id: CGWindowID
    let pid: pid_t
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var bounds: CGRect { CGRect(x: x, y: y, width: width, height: height) }
}

struct MirrorError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func frontWindow() throws -> MirrorWindow {
    guard let front = NSWorkspace.shared.frontmostApplication,
          front.bundleIdentifier == "com.apple.ScreenContinuity" else {
        throw MirrorError("请解锁 Mac，并把「iPhone 镜像」放在前台。")
    }

    let visible = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    let windows: [MirrorWindow] = visible.compactMap { window in
        guard window[kCGWindowOwnerPID as String] as? Int32 == front.processIdentifier,
              window[kCGWindowLayer as String] as? Int == 0,
              let id = window[kCGWindowNumber as String] as? CGWindowID,
              let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
              let x = bounds["X"], let y = bounds["Y"],
              let width = bounds["Width"], let height = bounds["Height"],
              width >= 180, height > width * 1.5 else { return nil }
        return MirrorWindow(id: id, pid: front.processIdentifier, x: x, y: y, width: width, height: height)
    }
    guard windows.count == 1, let window = windows.first else {
        throw MirrorError("未找到唯一的竖屏 iPhone 镜像窗口。")
    }
    return window
}

func click(_ point: CGPoint, expected: MirrorWindow) throws {
    guard CGPreflightPostEventAccess() else {
        throw MirrorError("当前运行进程没有 macOS 辅助功能的点按权限。")
    }
    guard point.x.isFinite, point.y.isFinite, expected.bounds.insetBy(dx: 5, dy: 5).contains(point),
          try frontWindow() == expected else {
        throw MirrorError("iPhone 镜像窗口已变化。")
    }
    let source = CGEventSource(stateID: .hidSystemState)
    guard let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left),
          let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
        throw MirrorError("无法创建 Mac 点按事件。")
    }
    move.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.03)
    down.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.03)
    up.post(tap: .cghidEventTap)
}

do {
    let args = CommandLine.arguments
    if args.count == 2, args[1] == "window" {
        guard CGPreflightScreenCaptureAccess() else {
            throw MirrorError("当前运行进程没有 macOS 屏幕录制权限。")
        }
        let data = try JSONEncoder().encode(frontWindow())
        FileHandle.standardOutput.write(data)
    } else if args.count == 5, args[1] == "click",
              let x = Double(args[3]), let y = Double(args[4]) {
        let window = try JSONDecoder().decode(MirrorWindow.self, from: Data(args[2].utf8))
        try click(CGPoint(x: x, y: y), expected: window)
    } else {
        throw MirrorError("Usage: iphone-mirror-window window | click <window-json> <x> <y>")
    }
} catch {
    FileHandle.standardError.write(Data(("\(error)\n").utf8))
    exit(1)
}
