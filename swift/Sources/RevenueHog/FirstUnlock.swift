import Foundation

extension HogClient {
    // MARK: - Before the first unlock

    /// Suspends as long as nobody has unlocked the device since it started. The
    /// system may start an app before that, for a push for example, and then
    /// neither the Keychain nor the settings nor the request queue can be read.
    /// To the SDK the phone would look new: it would hand every purchase on it
    /// to a user who does not exist, from an install that does not exist, and
    /// make another App Attest key.
    ///
    /// So everything waits here, in its order: the mailbox, `start()`, the open
    /// ping and what StoreKit tells. If the app ends before the unlock, the next
    /// launch does all of it.
    func waitForFirstUnlock() async {
        guard !isUnlocked() else { return }
        hadToWait = true
        if unlockWaiters.isEmpty {
            log.info("nobody has unlocked the device since it started, so nothing can be read yet. The SDK waits")
            Task {
                // An app that was asleep during the unlock is not told of it.
                while true {
                    try? await Task.sleep(nanoseconds: Self.unlockPause)
                    guard !unlockWaiters.isEmpty else { return }
                    await lookForUnlock()
                }
            }
        }
        await withCheckedContinuation { unlockWaiters.append($0) }
    }

    private static let unlockPause: UInt64 = 30_000_000_000

    /// Whether the SDK can read what it wrote down. It asks the Keychain once: a
    /// device that was unlocked stays readable until it is off, also behind the
    /// lock screen.
    func isUnlocked() -> Bool {
        if !wasUnlocked, unlockWaiters.isEmpty { wasUnlocked = canRead }
        return wasUnlocked
    }

    /// Nobody can have a locked phone's app in front of them. A Keychain that
    /// says so all the same is broken, and the SDK goes on without it.
    private var canRead: Bool { wasActive ? storage.settingsAreReadable : storage.isReadable }

    /// The system says that protected data can be read, or the app is active.
    func lookForUnlock(isActive: Bool = false) async {
        if isActive { wasActive = true }
        // The settings may follow a moment later.
        for pause in [0, 1, 4] as [UInt64] {
            if pause > 0 { try? await Task.sleep(nanoseconds: pause * 1_000_000_000) }
            guard !unlockWaiters.isEmpty else { return }
            if canRead { return stopWaiting() }
        }
    }

    /// Lets everything go on that waits for the first unlock.
    func stopWaiting() {
        guard !unlockWaiters.isEmpty else { return }
        wasUnlocked = true
        // Read when the settings looked empty. A no that the app has said since
        // stays one, and is not written down yet.
        if gate.switchedOn { gate.switchedOn = storage.automaticEventsEnabled }
        else { storage.automaticEventsEnabled = false }
        gate.off = Set(storage.automaticOff)
        recallLogin()
        let waiters = unlockWaiters
        unlockWaiters = []
        for waiter in waiters { waiter.resume() }
    }
}
