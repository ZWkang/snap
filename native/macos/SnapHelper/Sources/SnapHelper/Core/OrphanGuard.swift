import Darwin
import Foundation

/// Anti-zombie circuit breaker watching BOTH parent process exit (`DispatchSourceProcess`)
/// and stdin EOF, invoking `onOrphan` at most once so recording can flush its current fMP4 fragment
/// and exit within 200ms if the parent Electron process crashes or is `kill -9`'d.
public final class OrphanGuard: @unchecked Sendable {
  private let lock = NSLock()
  private var triggered = false
  private var stopped = false
  private var processSource: DispatchSourceProcess?
  private let parentPid: pid_t
  private let watchingActualParent: Bool
  private let onOrphan: @Sendable (String) -> Void

  public init(parentPid: pid_t = getppid(), onOrphan: @escaping @Sendable (String) -> Void) {
    self.parentPid = parentPid
    self.watchingActualParent = (parentPid == getppid())
    self.onOrphan = onOrphan
  }

  public func start() {
    let pid = self.parentPid
    if pid <= 1 {
      trigger(reason: "parent-already-exited")
      return
    }

    let queue = DispatchQueue(label: "com.snap.helper.orphan-guard", qos: .userInteractive)
    let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: queue)
    source.setEventHandler { [weak self] in
      self?.trigger(reason: "parent-exit-dispatch")
    }

    lock.lock()
    if stopped || triggered || processSource != nil {
      lock.unlock()
      source.cancel()
      return
    }
    self.processSource = source
    lock.unlock()

    source.resume()

    if watchingActualParent && getppid() != pid {
      trigger(reason: "parent-already-exited")
    } else if kill(pid, 0) != 0 && errno == ESRCH {
      trigger(reason: "parent-already-exited")
    }
  }

  public func notifyStdinEOF() {
    trigger(reason: "stdin-eof")
  }

  public func stop() {
    lock.lock()
    stopped = true
    let source = processSource
    processSource = nil
    lock.unlock()
    source?.cancel()
  }

  private func trigger(reason: String) {
    lock.lock()
    if triggered || stopped {
      lock.unlock()
      return
    }
    triggered = true
    let source = processSource
    processSource = nil
    lock.unlock()
    source?.cancel()
    onOrphan(reason)
  }

  deinit {
    stop()
  }
}
