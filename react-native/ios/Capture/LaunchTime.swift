import Foundation

/// How long this process took to start.
enum LaunchTime {
    /// iOS starts some processes ahead of time. One that takes longer than
    /// this was most likely one of them.
    static let longest: TimeInterval = 20

    /// The time from the start of the process to `at`, for the first caller in
    /// this process and nobody after. Nil when it is not known, or too long to
    /// be true.
    ///
    /// The caller makes sure that the process was started to show the app.
    static func once(at: Date = Date()) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard !isTaken else { return nil }
        isTaken = true
        return processStart.flatMap { milliseconds(from: $0, to: at) }
    }

    static func milliseconds(from start: Date, to end: Date) -> Int? {
        let seconds = end.timeIntervalSince(start)
        guard seconds > 0, seconds <= longest else { return nil }
        return Int((seconds * 1_000).rounded())
    }

    private static let lock = NSLock()
    private static var isTaken = false

    /// When the system started this process. From the kernel, because the time
    /// since the device was started is one of the things an app has to give a
    /// reason for in its privacy manifest.
    static var processStart: Date? {
        #if canImport(Darwin)
        var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_starttime
        return Date(timeIntervalSince1970: Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000)
        #else
        return nil
        #endif
    }
}
