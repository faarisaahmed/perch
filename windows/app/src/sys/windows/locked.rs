//! The lock screen. Windows shows it on a desktop of its own (Winlogon) that only its system account can see or type
//! on, so a locked PC can't be unlocked through roost.exe alone. With the owner's agreement (Setup, one administrator
//! prompt) a small service does that part:
//!
//! - It runs a copy of roost.exe in Program Files, where only an administrator can change it. Roost's own folder is
//!   the user's, and a system service must never run something any program of theirs could replace.
//! - The service itself only waits for Windows to say that a session was locked. It then starts the *worker* on that
//!   session's lock screen, and ends it when the session is unlocked. So there is nothing to talk to on an unlocked PC,
//!   and administrator prompts (which use the same desktop) are never shown or answered.
//! - The worker sends the picture of the lock screen to roost.exe and does the viewer's typing and clicking there, over
//!   two pipes that only that session's own user can open, on this PC only. What can be done with them is what anyone
//!   sitting at the locked PC can do: the PIN or password is still needed, and Windows still counts wrong ones.
use super::{capture, input};
use crate::jsonv;
use crate::media::yuv::I420;
use crate::planner::{Planner, Rect};
use crate::system::{DisplayInfo, SourceError, VideoSource};
use serde_json::json;
use std::ffi::c_void;
use std::io::{Read, Write};
use std::os::windows::io::FromRawHandle;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::{w, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::*;
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::Pipes::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::Services::*;
use windows::Win32::System::StationsAndDesktops::*;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Shell::{FOLDERID_ProgramFiles, SHGetKnownFolderPath, KF_FLAG_DEFAULT};

const SERVICE: PCWSTR = w!("RoostLockScreen");
/// Both sides say it first. The service's copy is only replaced with the owner's agreement, so it can be older.
const PROTOCOL: u32 = 1;
const MAX_MESSAGE: usize = 64 * 1024;

// ---- installed or not ------------------------------------------------------------------------------------------

/// Asked of Windows, not of the environment, which the user's programs can change.
fn folder() -> Option<std::path::PathBuf> {
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const c_void));
        Some(std::path::PathBuf::from(s?).join("Roost"))
    }
}

fn exe() -> Option<std::path::PathBuf> { Some(folder()?.join("roost-lock-screen.exe")) }

struct Sc(SC_HANDLE);
impl Drop for Sc { fn drop(&mut self) { unsafe { let _ = CloseServiceHandle(self.0); } } }

fn service(access: u32, manager: u32) -> Result<(Sc, Option<Sc>), String> {
    unsafe {
        let m = Sc(OpenSCManagerW(None, None, manager).map_err(|e| e.message())?);
        // (Only "there is no such service" means that: not being let in, say, is an error.)
        match OpenServiceW(m.0, SERVICE, access) {
            Ok(s) => Ok((m, Some(Sc(s)))),
            Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => Ok((m, None)),
            Err(e) => Err(e.message()),
        }
    }
}

pub fn installed() -> bool { matches!(service(SERVICE_QUERY_STATUS, SC_MANAGER_CONNECT), Ok((_, Some(_)))) }

fn stop(s: &Sc) {
    unsafe {
        let mut st = SERVICE_STATUS::default();
        let _ = ControlService(s.0, SERVICE_CONTROL_STOP, &mut st);
        for _ in 0..50 {
            if QueryServiceStatus(s.0, &mut st).is_err() || st.dwCurrentState == SERVICE_STOPPED { break; }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// `--lock-screen install`, as administrator.
fn install() -> Result<(), String> {
    let (dir, exe) = (folder().ok_or("no Program Files")?, exe().ok_or("no Program Files")?);
    let all = SERVICE_ALL_ACCESS;
    let (m, old) = service(all, SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)?;
    if let Some(s) = &old { stop(s); }
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    // (The stopped service's program can hold its file a moment longer.)
    let mut copied = std::fs::copy(&me, &exe);
    for _ in 0..20 { if copied.is_ok() { break; } std::thread::sleep(Duration::from_millis(200)); copied = std::fs::copy(&me, &exe); }
    if let Err(e) = copied {
        // The one before goes on as it was.
        if let Some(s) = &old { unsafe { let _ = StartServiceW(s.0, None); } }
        return Err(format!("{}: {e}", exe.display()));
    }
    let fresh = old.is_none();
    unsafe {
        let s = match old {
            Some(s) => s,
            None => Sc(CreateServiceW(m.0, SERVICE, w!("Roost lock screen"), all, SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START, SERVICE_ERROR_NORMAL,
                &HSTRING::from(format!("\"{}\" --lock-screen service", exe.display())), None, None, None, None, None).map_err(|e| e.message())?),
        };
        let mut text: Vec<u16> = "Lets the owner unlock this PC through Roost. It only does anything while the PC is locked.\0".encode_utf16().collect();
        let d = SERVICE_DESCRIPTIONW { lpDescription: PWSTR(text.as_mut_ptr()) };
        let _ = ChangeServiceConfig2W(s.0, SERVICE_CONFIG_DESCRIPTION, Some((&d as *const SERVICE_DESCRIPTIONW).cast()));
        let started = StartServiceW(s.0, None).map_err(|e| e.message());
        // Nothing half installed is left behind.
        if started.is_err() && fresh { let _ = DeleteService(s.0); let _ = std::fs::remove_file(&exe); let _ = std::fs::remove_dir(&dir); }
        started
    }
}

/// `--lock-screen remove`, as administrator.
fn remove() -> Result<(), String> {
    if let (_, Some(s)) = service(SERVICE_ALL_ACCESS, SC_MANAGER_CONNECT)? {
        stop(&s);
        unsafe { DeleteService(s.0).map_err(|e| e.message())?; }
    }
    if let (Some(d), Some(e)) = (folder(), exe()) {
        for _ in 0..20 { if std::fs::remove_file(&e).is_ok() || !e.exists() { break; } std::thread::sleep(Duration::from_millis(200)); }
        let _ = std::fs::remove_dir(d);
    }
    Ok(())
}

/// The `--lock-screen <what>` runs of roost.exe.
pub fn run(what: &str) -> i32 {
    let done = |r: Result<(), String>| match r { Ok(()) => 0, Err(e) => { eprintln!("{e}"); 1 } };
    match what {
        "install" => done(install()),
        "remove" => done(remove()),
        "service" => {
            let t = [SERVICE_TABLE_ENTRYW { lpServiceName: PWSTR(SERVICE.0 as *mut _), lpServiceProc: Some(service_main) }, SERVICE_TABLE_ENTRYW::default()];
            unsafe { StartServiceCtrlDispatcherW(t.as_ptr()).map_or(1, |_| 0) }
        }
        "worker" => worker(),
        _ => 2,
    }
}

// ---- locked or not ---------------------------------------------------------------------------------------------

/// What Windows says of the session. Unlike a look at the input desktop, an administrator prompt doesn't count.
fn session_locked(session: u32) -> bool {
    unsafe {
        let (mut p, mut n) = (PWSTR::null(), 0u32);
        if WTSQuerySessionInformationW(None, session, WTSSessionInfoEx, &mut p, &mut n).is_err() || p.is_null() { return false; }
        let i = &*(p.0 as *const WTSINFOEXW);
        // (0: locked, 1: unlocked.)
        let locked = n as usize >= std::mem::size_of::<WTSINFOEXW>() && i.Level == 1 && i.Data.WTSInfoExLevel1.SessionFlags == 0;
        WTSFreeMemory(p.0.cast());
        locked
    }
}

fn my_session() -> u32 {
    let mut s = 0;
    unsafe { let _ = ProcessIdToSessionId(GetCurrentProcessId(), &mut s); }
    s
}

pub fn locked() -> bool { session_locked(my_session()) }

// What SERVICE_CONTROL_SESSIONCHANGE says happened (not in the windows crate).
const WTS_SESSION_LOGOFF: u32 = 6;
const WTS_SESSION_LOCK: u32 = 7;
const WTS_SESSION_UNLOCK: u32 = 8;

// ---- the service -----------------------------------------------------------------------------------------------

enum Order { Locked(u32), Unlocked(u32), Stop }
static ORDERS: Mutex<Option<mpsc::Sender<Order>>> = Mutex::new(None);

unsafe extern "system" fn service_control(control: u32, event: u32, data: *mut c_void, _: *mut c_void) -> u32 {
    let order = match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => Order::Stop,
        SERVICE_CONTROL_SESSIONCHANGE => {
            let id = (*(data as *const WTSSESSION_NOTIFICATION)).dwSessionId;
            match event { WTS_SESSION_LOCK => Order::Locked(id), WTS_SESSION_UNLOCK | WTS_SESSION_LOGOFF => Order::Unlocked(id), _ => return 0 }
        }
        SERVICE_CONTROL_INTERROGATE => return 0,
        _ => return ERROR_CALL_NOT_IMPLEMENTED.0,
    };
    if let Some(tx) = ORDERS.lock().unwrap().as_ref() { let _ = tx.send(order); }
    0
}

struct Worker { process: HANDLE }
impl Worker {
    fn ended(&self) -> bool { unsafe { WaitForSingleObject(self.process, 0) == WAIT_OBJECT_0 } }
}
impl Drop for Worker {
    fn drop(&mut self) { unsafe { let _ = TerminateProcess(self.process, 0); let _ = CloseHandle(self.process); } }
}

unsafe extern "system" fn service_main(_: u32, _: *mut PWSTR) {
    let (tx, rx) = mpsc::channel();
    let first = tx.clone();
    *ORDERS.lock().unwrap() = Some(tx);
    let Ok(h) = RegisterServiceCtrlHandlerExW(SERVICE, Some(service_control), None) else { return };
    let say = |state, accept| {
        let s = SERVICE_STATUS { dwServiceType: SERVICE_WIN32_OWN_PROCESS, dwCurrentState: state, dwControlsAccepted: accept, ..Default::default() };
        let _ = SetServiceStatus(h, &s);
    };
    say(SERVICE_RUNNING, SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE);
    // Installed or restarted on a PC that is locked already.
    for id in sessions() { if session_locked(id) { let _ = first.send(Order::Locked(id)); } }
    // One for each locked session: with several people signed in, or Remote Desktop, more than one can be. (None: it
    // couldn't be started yet.)
    let mut workers: HashMap<u32, Option<Worker>> = HashMap::new();
    loop {
        match if workers.is_empty() { rx.recv().map_err(|_| RecvTimeoutError::Disconnected) } else { rx.recv_timeout(Duration::from_secs(2)) } {
            Ok(Order::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(Order::Unlocked(id)) => { workers.remove(&id); }
            // (The one before is ended first: it has the pipes' names.)
            Ok(Order::Locked(id)) => { workers.remove(&id); workers.insert(id, start_worker(id)); }
            // One that ended while its session is still locked is started again, or that PC couldn't be unlocked.
            Err(RecvTimeoutError::Timeout) => for (id, w) in workers.iter_mut() {
                if w.as_ref().is_none_or(Worker::ended) && session_locked(*id) { *w = None; *w = start_worker(*id); }
            },
        }
    }
    drop(workers);
    say(SERVICE_STOPPED, 0);
}

/// Every session on the PC, the console's and Remote Desktop's.
fn sessions() -> Vec<u32> {
    unsafe {
        let (mut p, mut n) = (std::ptr::null_mut::<WTS_SESSION_INFOW>(), 0u32);
        if WTSEnumerateSessionsW(None, 0, 1, &mut p, &mut n).is_err() || p.is_null() { return vec![]; }
        let ids = std::slice::from_raw_parts(p, n as usize).iter().map(|s| s.SessionId).filter(|id| *id != 0).collect(); // (0: the services' own.)
        WTSFreeMemory(p.cast());
        ids
    }
}

/// This program, as the system account, on the lock screen of that session.
fn start_worker(session: u32) -> Option<Worker> {
    // (Nobody signed in, as before the first sign-in: nothing to unlock.)
    session_user(session)?;
    unsafe {
        let (mut mine, mut token) = (HANDLE::default(), HANDLE::default());
        OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut mine).ok()?;
        let copied = DuplicateTokenEx(mine, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenPrimary, &mut token);
        let _ = CloseHandle(mine);
        copied.ok()?;
        let mut line: Vec<u16> = format!("\"{}\" --lock-screen worker\0", std::env::current_exe().ok()?.display()).encode_utf16().collect();
        let mut desktop: Vec<u16> = "winsta0\\Winlogon\0".encode_utf16().collect();
        let si = STARTUPINFOW { cb: std::mem::size_of::<STARTUPINFOW>() as u32, lpDesktop: PWSTR(desktop.as_mut_ptr()), ..Default::default() };
        let mut pi = PROCESS_INFORMATION::default();
        let ok = SetTokenInformation(token, TokenSessionId, (&session as *const u32).cast(), 4).is_ok()
            && CreateProcessAsUserW(Some(token), None, Some(PWSTR(line.as_mut_ptr())), None, None, false, CREATE_NO_WINDOW, None, None, &si, &mut pi).is_ok();
        let _ = CloseHandle(token);
        if !ok { return None; }
        let _ = CloseHandle(pi.hThread);
        Some(Worker { process: pi.hProcess })
    }
}

// ---- the pipes -------------------------------------------------------------------------------------------------

fn pipe_name(what: &str, session: u32) -> HSTRING { HSTRING::from(format!("\\\\.\\pipe\\roost-lock-screen-{session}-{what}")) }

/// The session's user, as a SID string: the only one besides the system that may open the pipes.
fn session_user(session: u32) -> Option<String> {
    unsafe {
        let mut t = HANDLE::default();
        WTSQueryUserToken(session, &mut t).ok()?;
        let mut buf = vec![0u64; 64];
        let mut n = 0;
        let got = GetTokenInformation(t, TokenUser, Some(buf.as_mut_ptr().cast()), 512, &mut n);
        let _ = CloseHandle(t);
        got.ok()?;
        let mut s = PWSTR::null();
        ConvertSidToStringSidW((*(buf.as_ptr() as *const TOKEN_USER)).User.Sid, &mut s).ok()?;
        let out = s.to_string().ok();
        let _ = LocalFree(Some(HLOCAL(s.0.cast())));
        out
    }
}

/// A pipe for one program of that user on this PC.
fn serve(what: &str, session: u32, user: &str, mode: FILE_FLAGS_AND_ATTRIBUTES, size: u32) -> Option<HANDLE> {
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        // (GW for the user would let them make more copies of the pipe: only what reading or writing it takes.)
        let rights = if mode == PIPE_ACCESS_OUTBOUND { "0x00120189" } else { "0x00120182" };
        // (Owned by the system: roost.exe looks for that, as no program of the user's can make such a pipe.)
        ConvertStringSecurityDescriptorToSecurityDescriptorW(&HSTRING::from(format!("O:SYD:P(A;;GA;;;SY)(A;;{rights};;;{user})")), SDDL_REVISION_1, &mut sd, None).ok()?;
        let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: false.into() };
        let h = CreateNamedPipeW(&pipe_name(what, session), mode | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1, size, size, 0, Some(&sa));
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        (!h.is_invalid()).then_some(h)
    }
}

fn accept(h: HANDLE) -> bool {
    unsafe { ConnectNamedPipe(h, None).is_ok() || GetLastError() == ERROR_PIPE_CONNECTED }
}

fn send(f: &mut std::fs::File, bytes: &[u8]) -> std::io::Result<()> {
    f.write_all(&(bytes.len() as u32).to_le_bytes())?;
    f.write_all(bytes)
}

fn receive(f: &mut std::fs::File, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut n = [0u8; 4];
    f.read_exact(&mut n)?;
    let n = u32::from_le_bytes(n) as usize;
    if n > limit { return Err(std::io::ErrorKind::InvalidData.into()); }
    let mut b = vec![0; n];
    f.read_exact(&mut b)?;
    Ok(b)
}

// ---- the worker, on the lock screen ----------------------------------------------------------------------------

#[derive(Clone, Default, PartialEq)]
struct Wanted { display: u32, w: usize, h: usize, round: u32 }

fn worker() -> i32 {
    // One of its threads gone would leave half a helper: end it, and the service starts another.
    std::panic::set_hook(Box::new(|_| std::process::exit(1)));
    super::set_dpi_aware();
    let session = my_session();
    let Some(user) = session_user(session) else { return 1 };
    // (The lock screen itself comes up a moment after Windows says "locked".)
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(100));
        if !session_locked(session) { std::process::exit(0); }
    });
    // (Locked again at once: the worker before this one can have the names a moment longer.)
    let name = |what, mode, size| (0..50).find_map(|i| { if i > 0 { std::thread::sleep(Duration::from_millis(100)); } serve(what, session, &user, mode, size) });
    let (Some(pictures), Some(typing)) = (name("pictures", PIPE_ACCESS_OUTBOUND, 1 << 20), name("typing", PIPE_ACCESS_INBOUND, 1 << 16))
        else { return 1 };
    let wanted = Arc::new(Mutex::new(Wanted::default()));
    let w2 = wanted.clone();
    let (p, t) = (pictures.0 as usize, typing.0 as usize);
    let show = std::thread::spawn(move || loop {
        let h = HANDLE(p as *mut c_void);
        if accept(h) { send_pictures(h, &w2); }
        unsafe { let _ = DisconnectNamedPipe(h); }
    });
    std::thread::spawn(move || loop {
        let h = HANDLE(t as *mut c_void);
        if accept(h) { take_typing(h, &wanted); }
        *wanted.lock().unwrap() = Wanted::default();
        unsafe { let _ = DisconnectNamedPipe(h); }
    });
    let _ = show.join();
    1
}

/// The thread follows the lock screen's desktop, and only that one. (An administrator prompt has the same desktop:
/// so it also has to be locked, at this very moment.)
fn on_lock_screen() -> bool {
    if !locked() { return false; }
    unsafe {
        let Ok(d) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS_FLAGS(0x1000_0000)) else { return false };
        // This is asked for every picture and key, and Windows doesn't close the handle of a desktop a thread is on: so
        // the thread only moves if it isn't there yet (it starts there), and then keeps that one.
        let here = GetThreadDesktop(GetCurrentThreadId()).is_ok_and(is_winlogon);
        if is_winlogon(d) && !here && SetThreadDesktop(d).is_ok() { return true; }
        let ok = here && is_winlogon(d);
        let _ = CloseDesktop(d);
        ok
    }
}

fn is_winlogon(d: HDESK) -> bool {
    let mut name = [0u16; 32];
    let got = unsafe { GetUserObjectInformationW(HANDLE(d.0), UOI_NAME, Some(name.as_mut_ptr().cast()), 64, None).is_ok() };
    got && String::from_utf16_lossy(&name).trim_end_matches('\0') == "Winlogon"
}

fn file(h: HANDLE) -> std::mem::ManuallyDrop<std::fs::File> {
    // The pipe outlives each client: never closed here.
    std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(h.0) })
}

fn send_pictures(h: HANDLE, wanted: &Mutex<Wanted>) {
    let mut f = file(h);
    if f.write_all(&PROTOCOL.to_le_bytes()).is_err() { return; }
    let mut have = Wanted::default();
    let mut source: Option<Box<dyn VideoSource>> = None;
    let mut pic = I420::new(2, 2);
    let mut beat = Instant::now();
    loop {
        // Nothing to send for a while: an empty message finds out whether anyone is still there.
        if beat.elapsed() > Duration::from_millis(500) { if send(&mut f, &[]).is_err() { return; } beat = Instant::now(); }
        let want = wanted.lock().unwrap().clone();
        if want.w == 0 || !on_lock_screen() { source = None; std::thread::sleep(Duration::from_millis(50)); continue; }
        if want != have || source.is_none() {
            let d = super::displays();
            let Some(d) = d.iter().find(|d| d.id == want.display).or_else(|| d.iter().find(|d| d.main)) else { std::thread::sleep(Duration::from_millis(200)); continue };
            pic = I420::new(want.w, want.h);
            source = capture::source_here(d).ok().map(|mut s| { s.configure(None, want.w, want.h); s });
            have = want;
        }
        let Some(s) = source.as_mut() else { std::thread::sleep(Duration::from_millis(200)); continue };
        match s.next(&mut pic, Duration::from_millis(40)) {
            Ok(true) => {
                let mut b = Vec::with_capacity(8 + pic.y.len() * 3 / 2);
                b.extend((pic.width as u32).to_le_bytes());
                b.extend((pic.height as u32).to_le_bytes());
                for p in [&pic.y, &pic.u, &pic.v] { b.extend_from_slice(p); }
                if send(&mut f, &b).is_err() { return; }
                beat = Instant::now();
            }
            Ok(false) => {}
            Err(_) => { source = None; std::thread::sleep(Duration::from_millis(100)); }
        }
    }
}

fn take_typing(h: HANDLE, wanted: &Mutex<Wanted>) {
    let mut f = file(h);
    let mut planner = Planner::new(Rect::default());
    let mut display = 0;
    while let Ok(b) = receive(&mut f, MAX_MESSAGE) {
        let Some(msg) = crate::ipc::parse_object(&b) else { continue };
        if jsonv::s(&msg, "t") == Some("lock-screen") {
            let n = |k| jsonv::i(&msg, k).unwrap_or(0);
            let (w, h) = (n("w").clamp(0, 8192) as usize & !1, n("h").clamp(0, 8192) as usize & !1);
            display = n("display") as u32;
            let mut v = wanted.lock().unwrap();
            *v = Wanted { display, w: if h == 0 { 0 } else { w }, h, round: v.round.wrapping_add(1) };
            continue;
        }
        if !on_lock_screen() { continue; }
        let d = super::displays();
        if let Some(d) = d.iter().find(|d| d.id == display).or_else(|| d.iter().find(|d| d.main)) { planner.bounds = d.rect; }
        input::post(&planner.plan(&msg));
    }
    if on_lock_screen() { input::post(&planner.release_all()); }
}

// ---- roost.exe's side ------------------------------------------------------------------------------------------

/// Where the viewer's typing goes while the lock screen is in the picture, and which LockScreen's it is.
static TYPING: Mutex<Option<(u64, std::fs::File)>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Whether the lock screen is what the viewer sees.
pub fn in_picture() -> bool { TYPING.lock().unwrap().is_some() }

/// Sends an input message to the lock screen. False: it isn't shown (any more), so it is for the desktop as usual.
pub fn input(payload: &[u8]) -> bool {
    let mut t = TYPING.lock().unwrap();
    let Some((_, f)) = t.as_mut() else { return false };
    if payload.len() <= MAX_MESSAGE && send(f, payload).is_ok() { return true; }
    *t = None;
    false
}

fn open(what: &str) -> Result<std::fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    let session = my_session();
    let name = pipe_name(what, session).to_string();
    let mut o = std::fs::OpenOptions::new();
    // (Writing as such would ask for the right to make more pipes of that name, which isn't given.)
    if what == "typing" { o.write(true).access_mode(0x0012_0182); } else { o.read(true); }
    // (Whoever serves the pipe may learn who we are, not act as us.)
    o.security_qos_flags(SECURITY_IDENTIFICATION.0);
    // Not there: the worker is still starting. Busy: it takes up to a second to notice that the one before has gone
    // (another display chosen, a viewer that connected again).
    let t = Instant::now();
    let f = loop {
        match o.open(&name) {
            Ok(f) => break f,
            Err(e) => {
                let busy = e.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32);
                if t.elapsed() > Duration::from_millis(if busy { 2000 } else { 500 }) { return Err(e.to_string()); }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    };
    // A password may be typed into this: only to the installed program, not to one that made a pipe of that name.
    let mut pid = 0;
    unsafe { GetNamedPipeServerProcessId(HANDLE(f.as_raw_handle()), &mut pid).map_err(|e| e.message())?; }
    // (Its owner too: anyone can start the installed program and make it do as they like, but not as the system.)
    if !is_worker(pid) || !made_by_the_system(HANDLE(f.as_raw_handle())) { return Err("the lock screen's pipe isn't Roost's".into()); }
    Ok(f)
}

fn made_by_the_system(h: HANDLE) -> bool {
    unsafe {
        let mut buf = [0u64; 64];
        let sd = PSECURITY_DESCRIPTOR(buf.as_mut_ptr().cast());
        let (mut n, mut owner, mut defaulted) = (0u32, PSID::default(), windows::core::BOOL::default());
        GetKernelObjectSecurity(h, OWNER_SECURITY_INFORMATION.0, Some(sd), 512, &mut n).is_ok()
            && GetSecurityDescriptorOwner(sd, &mut owner, &mut defaulted).is_ok()
            && !owner.is_invalid() && IsWellKnownSid(owner, WinLocalSystemSid).as_bool()
    }
}

fn is_worker(pid: u32) -> bool {
    unsafe {
        let Ok(p) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let (mut path, mut n) = ([0u16; 1024], 1024u32);
        let ok = QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut n).is_ok();
        let _ = CloseHandle(p);
        ok && exe().is_some_and(|e| e.display().to_string().eq_ignore_ascii_case(&String::from_utf16_lossy(&path[..n as usize])))
    }
}

/// The lock screen as a source of pictures, like any other display.
pub struct LockScreen { id: u64, display: u32, pictures: Receiver<Vec<u8>>, gone: Arc<AtomicBool>, size: (usize, usize), taken: Option<Instant> }

impl LockScreen {
    pub fn new(d: &DisplayInfo) -> Result<Self, String> {
        // (The one before, if it is still around, holds the pipe.)
        *TYPING.lock().unwrap() = None;
        let typing = open("typing")?;
        let mut f = open("pictures")?;
        let mut v = [0u8; 4];
        f.read_exact(&mut v).map_err(|e| e.to_string())?;
        if u32::from_le_bytes(v) != PROTOCOL { return Err("the lock screen helper is another version's: switch it off and on in Setup".into()); }
        let (tx, pictures) = mpsc::sync_channel(1);
        let gone = Arc::new(AtomicBool::new(false));
        let g = gone.clone();
        std::thread::Builder::new().name("roost-lock-screen".into()).spawn(move || {
            while let Ok(b) = receive(&mut f, 8192 * 8192 * 2) {
                if g.load(Ordering::Relaxed) { break; }
                if !b.is_empty() && tx.send(b).is_err() { break; }
            }
        }).map_err(|e| e.to_string())?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        *TYPING.lock().unwrap() = Some((id, typing));
        Ok(Self { id, display: d.id, pictures, gone, size: (0, 0), taken: None })
    }
}

impl Drop for LockScreen {
    fn drop(&mut self) {
        self.gone.store(true, Ordering::Relaxed);
        // (A newer one is made before this one goes: its typing stays.)
        let mut t = TYPING.lock().unwrap();
        if t.as_ref().is_some_and(|(id, _)| *id == self.id) { *t = None; }
    }
}

/// Locked, but the helper isn't there (yet): nothing to see, and asked for again every moment, so a session that starts
/// now still gets the lock screen, or the desktop once it is unlocked.
pub struct NotYet(String);

impl NotYet {
    pub fn new(why: String) -> Self {
        static SAID: Mutex<String> = Mutex::new(String::new());
        let mut said = SAID.lock().unwrap();
        if *said != why { crate::warn!("the lock screen can't be shown yet: {why} (said once until it changes)"); said.clone_from(&why); }
        Self(why)
    }
}

impl VideoSource for NotYet {
    fn configure(&mut self, _region: Option<Rect>, _w: usize, _h: usize) {}
    fn next(&mut self, _out: &mut I420, _timeout: Duration) -> Result<bool, SourceError> { Err(SourceError::Lost(format!("the lock screen: {}", self.0))) }
    fn name(&self) -> String { "the lock screen, not there yet".into() }
}

impl VideoSource for LockScreen {
    /// All of the display, whatever part or window was being shown: that is where the PIN goes.
    fn configure(&mut self, _region: Option<Rect>, w: usize, h: usize) {
        self.size = (w & !1, h & !1);
        input(json!({"t": "lock-screen", "display": self.display, "w": self.size.0, "h": self.size.1}).to_string().as_bytes());
    }

    fn next(&mut self, out: &mut I420, timeout: Duration) -> Result<bool, SourceError> {
        let mut b = match self.pictures.recv_timeout(timeout) {
            Ok(b) => b,
            Err(RecvTimeoutError::Timeout) => return Ok(false),
            Err(RecvTimeoutError::Disconnected) => return Err(SourceError::Lost("the lock screen is gone".into())),
        };
        loop { match self.pictures.try_recv() { Ok(n) => b = n, Err(TryRecvError::Empty | TryRecvError::Disconnected) => break } }
        let (w, h) = self.size;
        let (y, c) = (w * h, (w / 2) * (h / 2));
        // (One of the size asked for before can still be on its way.)
        if b.len() != 8 + y + 2 * c || b[..4] != (w as u32).to_le_bytes() || (out.width, out.height) != (w, h) { return Ok(false); }
        out.y.copy_from_slice(&b[8..8 + y]);
        out.u.copy_from_slice(&b[8 + y..8 + y + c]);
        out.v.copy_from_slice(&b[8 + y + c..]);
        self.taken = Some(Instant::now());
        Ok(true)
    }

    fn taken(&self) -> Option<Instant> { self.taken }
    fn name(&self) -> String { "the lock screen".into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A program of the user's that takes the pipe's name first isn't taken for the helper, whatever it runs as.
    #[test]
    fn a_pipe_the_system_did_not_make_is_refused() {
        use std::os::windows::io::AsRawHandle;
        let name = format!("\\\\.\\pipe\\roost-lock-screen-test-{}", std::process::id());
        let h = unsafe { CreateNamedPipeW(&HSTRING::from(name.as_str()), PIPE_ACCESS_OUTBOUND, PIPE_TYPE_BYTE, 1, 64, 64, 0, None) };
        assert!(!h.is_invalid());
        let f = std::fs::File::open(&name).unwrap();
        assert!(!made_by_the_system(HANDLE(f.as_raw_handle())));
        unsafe { let _ = CloseHandle(h); }
    }

    /// The whole of it, on a PC made for it (ROOST_LOCK_TEST holds the account's password, as GitHub's do in
    /// windows-ci.yml): installed, locked, seen, the password typed, unlocked, removed.
    #[test]
    fn the_pc_is_unlocked_through_its_lock_screen() {
        let Ok(password) = std::env::var("ROOST_LOCK_TEST") else { return };
        let roost = std::env::var("ROOST_EXE").expect("ROOST_EXE");
        let ask = |what: &str| std::process::Command::new(&roost).args(["--lock-screen", what]).status().unwrap().success();
        let until = |what: &str, ok: &dyn Fn() -> bool| {
            let t = Instant::now();
            while !ok() { assert!(t.elapsed() < Duration::from_secs(15), "{what}: not within 15 s"); std::thread::sleep(Duration::from_millis(50)); }
            println!("lock screen: {what} after {} ms", t.elapsed().as_millis());
        };
        let main = super::super::displays().into_iter().find(|d| d.main).unwrap();
        assert!(ask("install") && installed());
        assert!(!locked() && LockScreen::new(&main).is_err(), "nothing to talk to on an unlocked PC");
        assert!(super::super::lock_screen());
        until("locked", &locked);
        let source = std::cell::RefCell::new(None);
        until("the helper is there", &|| { *source.borrow_mut() = LockScreen::new(&main).map_err(|e| println!("lock screen: {e}")).ok(); source.borrow().is_some() });
        let mut s = source.into_inner().unwrap();
        let mut pic = I420::new(640, 360);
        s.configure(None, 640, 360);
        // (The first can be from before the lock screen has faded in.)
        let (mut pictures, mut seen, t) = (0, 0, Instant::now());
        while seen <= 5 && t.elapsed() < Duration::from_secs(10) {
            if s.next(&mut pic, Duration::from_millis(100)).unwrap() { pictures += 1; seen = pic.y.iter().filter(|v| **v > 40).count() * 100 / pic.y.len(); }
        }
        println!("lock screen: seen after {} ms, in picture {pictures}, {seen}% of it lighter than black", t.elapsed().as_millis());
        assert!(seen > 5);
        let press = |c: &str, k: &str| for d in [true, false] { assert!(input(json!({"t": "k", "c": c, "k": k, "d": d, "m": 0}).to_string().as_bytes())); };
        // As a person would: a key to open it, a look at the password box, and again if it wasn't there yet.
        for attempt in 1..=3 {
            press("Space", " ");
            std::thread::sleep(Duration::from_secs(4));
            press("Backspace", "Backspace");
            assert!(input(json!({"t": "txt", "s": password}).to_string().as_bytes()));
            std::thread::sleep(Duration::from_millis(700));
            while s.next(&mut pic, Duration::from_millis(100)).unwrap() {}
            if let Ok(f) = std::env::var("ROOST_LOCK_PICTURE") { let mut o = b"P5 640 360 255\n".to_vec(); o.extend(&pic.y); let _ = std::fs::write(format!("{f}{attempt}.pgm"), o); }
            press("Enter", "Enter");
            let t = Instant::now();
            while locked() && t.elapsed() < Duration::from_secs(6) { std::thread::sleep(Duration::from_millis(50)); }
            println!("lock screen: attempt {attempt}: {}", if locked() { "still locked".into() } else { format!("unlocked after {} ms", t.elapsed().as_millis()) });
            if !locked() { break; }
        }
        until("unlocked", &|| !locked());
        until("the helper is gone again", &|| LockScreen::new(&main).is_err());
        assert!(ask("remove") && !installed() && !exe().unwrap().exists());
    }
}
