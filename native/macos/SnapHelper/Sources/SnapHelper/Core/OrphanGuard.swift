import Darwin
import Foundation

/// Anti-zombie circuit breaker watching BOTH parent process exit (`kqueue(EVFILT_PROC, NOTE_EXIT)`)
/// and stdin EOF, invoking `onOrphan` at most once so recording can flush its current fMP4 fragment
/// and exit within 200ms if the parent Electron process crashes or is `kill -9`'d.
public final class OrphanGuard: @unchecked Sendable {
  private let lock = NSLock()
  private var triggered = false
  private var stopped = false
  private var kqueueFD: Int32 = -1
  private let parentPid: pid_t
  private let onOrphan: @Sendable (String) -> Void

  public init(parentPid: pid_t = getppid(), onOrphan: @escaping @Sendable (String) -> Void) {
    self.parentPid = parentPid
    self.onOrphan = onOrphan
  }

  public func start() {
    let pid = self.parentPid
    guard pid > 1 else {
      // Already reparented to PID 1 before startup monitoring began
      return
    }

    let kq = kqueue()
    guard kq >= 0 else { return }

    lock.lock()
    if stopped {
      lock.unlock()
      close(kq)
      return
    }
    self.kqueueFD = kq
    lock.unlock()

    let queue = DispatchQueue(label: "com.snap.helper.orphan-guard", qos: .userInteractive)
    queue.async { [weak self] in
      var change = kevent(
        ident: UInt(pid),
        filter: Int16(EVFILT_PROC),
        flags: UInt16(EV_ADD | EV_ONESHOT),
        fflags: UInt32(NOTE_EXIT),
        data: 0,
        udata: nil
      )
      var event = kevent()
      let result = kevent(kq, &change, 1, &event, 1, nil)
      let err = errno

      guard let self else {
        close(kq)
        return
      }

      self.lock.lock()
      let wasStopped = self.stopped
      self.lock.unlock()

      if wasStopped {
        return
      }

      if result > 0 && (event.fflags & UInt32(NOTE_EXIT)) != 0 {
        self.trigger(reason: "parent-exit-kqueue")
      } else if result < 0 && err == ESRCH {
        // Parent process already terminated before EV_ADD completed
        self.trigger(reason: "parent-already-exited")
      }
    }
  }

  public func notifyStdinEOF() {
    trigger(reason: "stdin-eof")
  }

  public func stop() {
    lock.lock()
    stopped = true
    let fd = kqueueFD
    kqueueFD = -1
    lock.unlock()
    if fd >= 0 {
      close(fd)
    }
  }

  private func trigger(reason: String) {
    lock.lock()
    if triggered || stopped {
      lock.unlock()
      return
    }
    triggered = true
    lock.unlock()
    onOrphan(reason)
  }

  deinit {
    stop()
  }
}
