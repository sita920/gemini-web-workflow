import ctypes, ctypes.wintypes as w, sys
ntdll = ctypes.WinDLL("ntdll")
k32 = ctypes.WinDLL("kernel32")
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_VM_READ = 0x10
class US(ctypes.Structure):
    _fields_=[("Length",ctypes.c_ushort),("MaximumLength",ctypes.c_ushort),("Buffer",ctypes.c_void_p)]
def cmdline(pid):
    h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|PROCESS_VM_READ, False, pid)
    if not h:
        return "OpenProcess failed err=%d" % ctypes.get_last_error()
    size = w.ULONG(0)
    ntdll.NtQueryInformationProcess(h, 60, None, 0, ctypes.byref(size))
    buf = ctypes.create_string_buffer(size.value)
    st = ntdll.NtQueryInformationProcess(h, 60, buf, size.value, ctypes.byref(size))
    if st != 0:
        return "NtQuery status=0x%x" % st
    us = US.from_buffer(buf)
    return ctypes.wstring_at(us.Buffer, us.Length//2) if us.Length else ""
for pid in sys.argv[1:]:
    print(pid, "=>", cmdline(int(pid)))
