"""Isolated Python worker. Only the parent launches it, in an empty directory.

Do not read the model's input until *both* kernel policies are enforced.
Never import the viewer here. There is no fallback to unrestricted exec.
"""

import ctypes as c
import errno
import json
import os
from pathlib import Path
import resource
import struct
import sys
import sysconfig
import traceback


def check(result):
    if result < 0:
        raise OSError("isolation unavailable")
    return result


def isolate():
    if sys.platform != "linux" or os.geteuid() == 0:
        raise OSError("requires unprivileged Linux")
    libc = c.CDLL(None)
    sec = c.CDLL("libseccomp.so.2")
    resolve = sec.seccomp_syscall_resolve_name
    check(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS

    # Landlock ABI 3 covers all filesystem rights through TRUNCATE.
    create = check(resolve(b"landlock_create_ruleset"))
    add = check(resolve(b"landlock_add_rule"))
    restrict = check(resolve(b"landlock_restrict_self"))
    if libc.syscall(create, None, 0, 1) < 3:
        raise OSError("requires Landlock ABI 3")
    rights = c.c_uint64((1 << 15) - 1)
    rules = check(libc.syscall(create, c.byref(rights), c.sizeof(rights), 0))
    stdlib = Path(sysconfig.get_path("stdlib"))
    packages = Path(sysconfig.get_path("purelib"))
    roots = [stdlib, packages, Path("/usr/share/fonts")]
    multiarch = sysconfig.get_config_var("MULTIARCH")
    if multiarch:
        roots.append(Path("/usr/lib") / multiarch)
    for root in roots:
        if not root.is_dir():
            continue
        if Path(__file__).resolve().is_relative_to(root.resolve()):
            raise OSError("runtime includes the viewer")
        fd = os.open(root, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        # struct landlock_path_beneath_attr, READ_FILE | READ_DIR only
        rule = struct.pack("=Qi", (1 << 2) | (1 << 3), fd)
        check(libc.syscall(add, rules, 1, rule, 0))
        os.close(fd)
    check(libc.syscall(restrict, rules, 0))
    os.close(rules)

    # Only in-process computation, read-only imports and inherited output
    # descriptors. No sockets, exec, clone, signals to other processes,
    # process inspection, filesystem mutations, ioctl or io_uring.
    sec.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(sec.seccomp_init(0x00050000 | errno.EPERM))  # SCMP_ACT_ERRNO
    if not ctx:
        raise OSError("cannot allocate filter")
    for name in """
        read readv pread64 write writev close lseek fstat newfstatat statx openat
        getdents64 getcwd access faccessat faccessat2
        mmap mprotect munmap mremap madvise brk futex sched_getaffinity sched_yield
        rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack
        getpid gettid getuid geteuid getgid getegid getrandom
        clock_gettime clock_getres clock_nanosleep gettimeofday nanosleep getrusage
        exit exit_group
    """.split():
        nr = resolve(name.encode())
        if nr >= 0:
            check(sec.seccomp_rule_add(ctx, 0x7FFF0000, nr, 0))  # SCMP_ACT_ALLOW
    check(sec.seccomp_load(ctx))
    sec.seccomp_release(ctx)


def main():
    try:
        for kind, value in (
            (resource.RLIMIT_CPU, 20),
            (resource.RLIMIT_AS, 1536 * 1024**2),
            (resource.RLIMIT_FSIZE, 16 * 1024**2),
            (resource.RLIMIT_CORE, 0),
            (resource.RLIMIT_NOFILE, 64),
        ):
            resource.setrlimit(kind, (value, value))
        # Initialize the trusted font cache in the disposable cwd before
        # disabling all writes. No code, rc files or data from the caller.
        import matplotlib.pyplot as plt

        # Fixed application defaults only. The model supplies code on stdin.
        plt.rcParams.update(json.loads(sys.argv[2]))
        plots = os.fdopen(int(sys.argv[1]), "wb")
        sys.argv = ["calculation.py"]
        if len(os.listdir("/proc/self/task")) != 1:
            raise OSError("worker must be single-threaded")
        isolate()
    except Exception:
        sys.exit(120)

    code = sys.stdin.buffer.read().decode("utf-8")
    try:
        exec(compile(code, "calculation.py", "exec"), {"__name__": "__main__"})
        # Send raw pixels, never a model-supplied path or an encoded file
        # for the host to open. The parent validates and encodes the PNG.
        figures = plt.get_fignums()
        if len(figures) > 3:
            raise ValueError("1回に作図できるのは3枚までです。")
        for number in figures:
            figure = plt.figure(number)
            w, h = figure.get_size_inches()
            figure.set_dpi(min(140, 1400 / w, 980 / h))
            figure.canvas.draw()
            pixels = figure.canvas.buffer_rgba()
            plots.write(struct.pack("!II", pixels.shape[1], pixels.shape[0]))
            plots.write(pixels)
        plots.close()
    except BaseException as exc:
        traceback.print_exception(type(exc), exc, exc.__traceback__.tb_next, limit=5)
        sys.exit(1)


if __name__ == "__main__":
    main()
