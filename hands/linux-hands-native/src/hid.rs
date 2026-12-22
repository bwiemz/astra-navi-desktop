//! Zero-dependency native Linux HID injection backend:
//!   1. Wayland `org.freedesktop.portal.RemoteDesktop.ConnectToEIS` + `libei` wire client
//!   2. Native Linux `/dev/uinput` kernel virtual absolute pointer + keyboard (`ioctl`)
//!   3. Strict fail-closed validation, bounded timeouts, and automatic key/button release on `Drop`.
//!
//! Keeps `Cargo.toml` strictly crate-free (`[dependencies]` empty) and release binary `< 3 MB`.

use std::env;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::atspi::{parse_dbus_address, DbusEndpoint, DbusReader, DbusWriter};
use crate::has_binary;

pub const EIS_IO_TIMEOUT: Duration = Duration::from_millis(1500);
pub const MAX_EIS_FRAME_BYTES: usize = 65_536;
pub const UINPUT_ABS_MAX: i32 = 65_535;

// ---------- Linux evdev & uinput constants (uapi/linux/input-event-codes.h & uinput.h) ----------

pub const EV_SYN: u16 = 0x00;
pub const EV_KEY: u16 = 0x01;
pub const EV_REL: u16 = 0x02;
pub const EV_ABS: u16 = 0x03;

pub const SYN_REPORT: u16 = 0x00;
pub const REL_WHEEL: u16 = 0x08;
pub const ABS_X: u16 = 0x00;
pub const ABS_Y: u16 = 0x01;

pub const BTN_LEFT: u16 = 0x110;
pub const BTN_RIGHT: u16 = 0x111;
pub const BTN_MIDDLE: u16 = 0x112;

pub const KEY_ESC: u16 = 1;
pub const KEY_1: u16 = 2;
pub const KEY_2: u16 = 3;
pub const KEY_3: u16 = 4;
pub const KEY_4: u16 = 5;
pub const KEY_5: u16 = 6;
pub const KEY_6: u16 = 7;
pub const KEY_7: u16 = 8;
pub const KEY_8: u16 = 9;
pub const KEY_9: u16 = 10;
pub const KEY_0: u16 = 11;
pub const KEY_MINUS: u16 = 12;
pub const KEY_EQUAL: u16 = 13;
pub const KEY_BACKSPACE: u16 = 14;
pub const KEY_TAB: u16 = 15;
pub const KEY_Q: u16 = 16;
pub const KEY_W: u16 = 17;
pub const KEY_E: u16 = 18;
pub const KEY_R: u16 = 19;
pub const KEY_T: u16 = 20;
pub const KEY_Y: u16 = 21;
pub const KEY_U: u16 = 22;
pub const KEY_I: u16 = 23;
pub const KEY_O: u16 = 24;
pub const KEY_P: u16 = 25;
pub const KEY_LEFTBRACE: u16 = 26;
pub const KEY_RIGHTBRACE: u16 = 27;
pub const KEY_ENTER: u16 = 28;
pub const KEY_LEFTCTRL: u16 = 29;
pub const KEY_A: u16 = 30;
pub const KEY_S: u16 = 31;
pub const KEY_D: u16 = 32;
pub const KEY_F: u16 = 33;
pub const KEY_G: u16 = 34;
pub const KEY_H: u16 = 35;
pub const KEY_J: u16 = 36;
pub const KEY_K: u16 = 37;
pub const KEY_L: u16 = 38;
pub const KEY_SEMICOLON: u16 = 39;
pub const KEY_APOSTROPHE: u16 = 40;
pub const KEY_GRAVE: u16 = 41;
pub const KEY_LEFTSHIFT: u16 = 42;
pub const KEY_BACKSLASH: u16 = 43;
pub const KEY_Z: u16 = 44;
pub const KEY_X: u16 = 45;
pub const KEY_C: u16 = 46;
pub const KEY_V: u16 = 47;
pub const KEY_B: u16 = 48;
pub const KEY_N: u16 = 49;
pub const KEY_M: u16 = 50;
pub const KEY_COMMA: u16 = 51;
pub const KEY_DOT: u16 = 52;
pub const KEY_SLASH: u16 = 53;
pub const KEY_RIGHTSHIFT: u16 = 54;
pub const KEY_LEFTALT: u16 = 56;
pub const KEY_SPACE: u16 = 57;
pub const KEY_F1: u16 = 59;
pub const KEY_F2: u16 = 60;
pub const KEY_F3: u16 = 61;
pub const KEY_F4: u16 = 62;
pub const KEY_F5: u16 = 63;
pub const KEY_F6: u16 = 64;
pub const KEY_F7: u16 = 65;
pub const KEY_F8: u16 = 66;
pub const KEY_F9: u16 = 67;
pub const KEY_F10: u16 = 68;
pub const KEY_F11: u16 = 87;
pub const KEY_F12: u16 = 88;
pub const KEY_RIGHTCTRL: u16 = 97;
pub const KEY_RIGHTALT: u16 = 100;
pub const KEY_HOME: u16 = 102;
pub const KEY_UP: u16 = 103;
pub const KEY_PAGEUP: u16 = 104;
pub const KEY_LEFT: u16 = 105;
pub const KEY_RIGHT: u16 = 106;
pub const KEY_END: u16 = 107;
pub const KEY_DOWN: u16 = 108;
pub const KEY_PAGEDOWN: u16 = 109;
pub const KEY_INSERT: u16 = 110;
pub const KEY_DELETE: u16 = 111;
pub const KEY_LEFTMETA: u16 = 125;
pub const KEY_RIGHTMETA: u16 = 126;

const BUS_VIRTUAL: u16 = 0x06;

// Linux ioctl numbers for /dev/uinput (arch-independent _IO/_IOW on x86_64 & aarch64)
const UINPUT_IOCTL_BASE: u64 = b'U' as u64;
const fn ioc(dir: u64, ty: u64, nr: u64, size: u64) -> u64 {
    (dir << 30) | (size << 16) | (ty << 8) | nr
}
const UI_DEV_CREATE: u64 = ioc(0, UINPUT_IOCTL_BASE, 1, 0);
const UI_DEV_DESTROY: u64 = ioc(0, UINPUT_IOCTL_BASE, 2, 0);
const UI_DEV_SETUP: u64 = ioc(1, UINPUT_IOCTL_BASE, 3, std::mem::size_of::<UinputSetup>() as u64);
const UI_ABS_SETUP: u64 =
    ioc(1, UINPUT_IOCTL_BASE, 4, std::mem::size_of::<UinputAbsSetup>() as u64);
const UI_SET_EVBIT: u64 = ioc(1, UINPUT_IOCTL_BASE, 100, 4);
const UI_SET_KEYBIT: u64 = ioc(1, UINPUT_IOCTL_BASE, 101, 4);
const UI_SET_RELBIT: u64 = ioc(1, UINPUT_IOCTL_BASE, 102, 4);
const UI_SET_ABSBIT: u64 = ioc(1, UINPUT_IOCTL_BASE, 103, 4);

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Timeval {
    pub tv_sec: isize,
    pub tv_usec: isize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InputEvent {
    pub time: Timeval,
    pub ev_type: u16,
    pub code: u16,
    pub value: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct InputId {
    pub bustype: u16,
    pub vendor: u16,
    pub product: u16,
    pub version: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct UinputSetup {
    pub id: InputId,
    pub name: [u8; 80],
    pub ff_effects_max: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct InputAbsInfo {
    pub value: i32,
    pub minimum: i32,
    pub maximum: i32,
    pub fuzz: i32,
    pub flat: i32,
    pub resolution: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct UinputAbsSetup {
    pub code: u16,
    pub _pad: u16,
    pub absinfo: InputAbsInfo,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct IoVec {
    iov_base: *mut u8,
    iov_len: usize,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct MsgHdr {
    msg_name: *mut u8,
    msg_namelen: u32,
    msg_iov: *mut IoVec,
    msg_iovlen: usize,
    msg_control: *mut u8,
    msg_controllen: usize,
    msg_flags: i32,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct CMsgHdr {
    cmsg_len: usize,
    cmsg_level: i32,
    cmsg_type: i32,
}

#[cfg(target_os = "linux")]
const SOL_SOCKET: i32 = 1;
#[cfg(target_os = "linux")]
const SCM_RIGHTS: i32 = 1;
#[cfg(target_os = "linux")]
const MSG_CMSG_CLOEXEC: i32 = 0x4000_0000;
#[cfg(target_os = "linux")]
const O_NONBLOCK: i32 = 0o4000;
#[cfg(target_os = "linux")]
const O_CLOEXEC: i32 = 0o2000000;

#[cfg(all(target_os = "linux", test))]
extern "C" {
    fn sendmsg(sockfd: i32, msg: *const MsgHdr, flags: i32) -> isize;
}

#[cfg(target_os = "linux")]
extern "C" {
    fn ioctl(fd: i32, request: u64, ...) -> i32;
    fn recvmsg(sockfd: i32, msg: *mut MsgHdr, flags: i32) -> isize;
    fn close(fd: i32) -> i32;
}

/// Maps a normalized key token (e.g. `"ctrl"`, `"enter"`, `"a"`, `"f5"`) to a Linux evdev keycode.
pub fn map_key_to_evdev(token: &str) -> Option<u16> {
    match token.trim().to_ascii_lowercase().as_str() {
        "esc" | "escape" => Some(KEY_ESC),
        "1" => Some(KEY_1),
        "2" => Some(KEY_2),
        "3" => Some(KEY_3),
        "4" => Some(KEY_4),
        "5" => Some(KEY_5),
        "6" => Some(KEY_6),
        "7" => Some(KEY_7),
        "8" => Some(KEY_8),
        "9" => Some(KEY_9),
        "0" => Some(KEY_0),
        "-" | "minus" => Some(KEY_MINUS),
        "=" | "equal" | "+" | "plus" => Some(KEY_EQUAL),
        "backspace" => Some(KEY_BACKSPACE),
        "tab" => Some(KEY_TAB),
        "q" => Some(KEY_Q),
        "w" => Some(KEY_W),
        "e" => Some(KEY_E),
        "r" => Some(KEY_R),
        "t" => Some(KEY_T),
        "y" => Some(KEY_Y),
        "u" => Some(KEY_U),
        "i" => Some(KEY_I),
        "o" => Some(KEY_O),
        "p" => Some(KEY_P),
        "[" | "bracketleft" => Some(KEY_LEFTBRACE),
        "]" | "bracketright" => Some(KEY_RIGHTBRACE),
        "enter" | "return" => Some(KEY_ENTER),
        "ctrl" | "control" | "control_l" => Some(KEY_LEFTCTRL),
        "control_r" => Some(KEY_RIGHTCTRL),
        "a" => Some(KEY_A),
        "s" => Some(KEY_S),
        "d" => Some(KEY_D),
        "f" => Some(KEY_F),
        "g" => Some(KEY_G),
        "h" => Some(KEY_H),
        "j" => Some(KEY_J),
        "k" => Some(KEY_K),
        "l" => Some(KEY_L),
        ";" | "semicolon" => Some(KEY_SEMICOLON),
        "'" | "apostrophe" => Some(KEY_APOSTROPHE),
        "`" | "grave" => Some(KEY_GRAVE),
        "shift" | "shift_l" => Some(KEY_LEFTSHIFT),
        "shift_r" => Some(KEY_RIGHTSHIFT),
        "\\" | "backslash" => Some(KEY_BACKSLASH),
        "z" => Some(KEY_Z),
        "x" => Some(KEY_X),
        "c" => Some(KEY_C),
        "v" => Some(KEY_V),
        "b" => Some(KEY_B),
        "n" => Some(KEY_N),
        "m" => Some(KEY_M),
        "," | "comma" => Some(KEY_COMMA),
        "." | "period" | "dot" => Some(KEY_DOT),
        "/" | "slash" => Some(KEY_SLASH),
        "alt" | "alt_l" => Some(KEY_LEFTALT),
        "alt_r" | "altgr" => Some(KEY_RIGHTALT),
        "space" => Some(KEY_SPACE),
        "f1" => Some(KEY_F1),
        "f2" => Some(KEY_F2),
        "f3" => Some(KEY_F3),
        "f4" => Some(KEY_F4),
        "f5" => Some(KEY_F5),
        "f6" => Some(KEY_F6),
        "f7" => Some(KEY_F7),
        "f8" => Some(KEY_F8),
        "f9" => Some(KEY_F9),
        "f10" => Some(KEY_F10),
        "f11" => Some(KEY_F11),
        "f12" => Some(KEY_F12),
        "home" => Some(KEY_HOME),
        "up" | "arrowup" => Some(KEY_UP),
        "pageup" | "page_up" => Some(KEY_PAGEUP),
        "left" | "arrowleft" => Some(KEY_LEFT),
        "right" | "arrowright" => Some(KEY_RIGHT),
        "end" => Some(KEY_END),
        "down" | "arrowdown" => Some(KEY_DOWN),
        "pagedown" | "page_down" => Some(KEY_PAGEDOWN),
        "insert" => Some(KEY_INSERT),
        "del" | "delete" | "forwarddelete" => Some(KEY_DELETE),
        "super" | "meta" | "win" | "logo" | "super_l" => Some(KEY_LEFTMETA),
        "super_r" => Some(KEY_RIGHTMETA),
        _ => None,
    }
}

pub fn is_modifier_evdev(code: u16) -> bool {
    matches!(
        code,
        KEY_LEFTCTRL
            | KEY_RIGHTCTRL
            | KEY_LEFTSHIFT
            | KEY_RIGHTSHIFT
            | KEY_LEFTALT
            | KEY_RIGHTALT
            | KEY_LEFTMETA
            | KEY_RIGHTMETA
    )
}

pub fn map_button_to_evdev(button: &str) -> Option<u16> {
    match button {
        "left" => Some(BTN_LEFT),
        "right" => Some(BTN_RIGHT),
        "middle" => Some(BTN_MIDDLE),
        _ => None,
    }
}

/// Builds a deterministic sequence of `InputEvent`s for an absolute pointer move + optional clicks.
pub fn build_uinput_pointer_events(
    x_norm: f64,
    y_norm: f64,
    button: &str,
    clicks: i64,
) -> Result<Vec<InputEvent>, String> {
    if !x_norm.is_finite() || !y_norm.is_finite() {
        return Err("Pointer coordinates must be finite.".to_string());
    }
    let btn = map_button_to_evdev(button)
        .ok_or_else(|| format!("Unsupported pointer button \"{button}\"."))?;
    let ax = (x_norm.clamp(0.0, 1.0) * (UINPUT_ABS_MAX as f64)).round() as i32;
    let ay = (y_norm.clamp(0.0, 1.0) * (UINPUT_ABS_MAX as f64)).round() as i32;
    let count = clicks.clamp(0, 3) as usize;

    let mut events = Vec::with_capacity(3 + count * 4);
    events.push(InputEvent {
        time: Timeval::default(),
        ev_type: EV_ABS,
        code: ABS_X,
        value: ax,
    });
    events.push(InputEvent {
        time: Timeval::default(),
        ev_type: EV_ABS,
        code: ABS_Y,
        value: ay,
    });
    events.push(InputEvent {
        time: Timeval::default(),
        ev_type: EV_SYN,
        code: SYN_REPORT,
        value: 0,
    });
    for _ in 0..count {
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_KEY,
            code: btn,
            value: 1,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_SYN,
            code: SYN_REPORT,
            value: 0,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_KEY,
            code: btn,
            value: 0,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_SYN,
            code: SYN_REPORT,
            value: 0,
        });
    }
    Ok(events)
}

/// Builds a deterministic sequence of `InputEvent`s for wheel scroll notches (positive = down).
pub fn build_uinput_scroll_events(notches: i64) -> Vec<InputEvent> {
    let clamped = notches.clamp(-20, 20);
    if clamped == 0 {
        return Vec::new();
    }
    // Linux evdev REL_WHEEL uses positive = scroll up, negative = scroll down.
    let step_val: i32 = if clamped > 0 { -1 } else { 1 };
    let steps = clamped.unsigned_abs() as usize;
    let mut events = Vec::with_capacity(steps * 2);
    for _ in 0..steps {
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_REL,
            code: REL_WHEEL,
            value: step_val,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_SYN,
            code: SYN_REPORT,
            value: 0,
        });
    }
    events
}

/// Builds a deterministic sequence of `InputEvent`s for a key chord (modifiers held, main keys repeated, modifiers released in reverse).
pub fn build_uinput_key_events(keys: &[String], times: i64) -> Result<Vec<InputEvent>, String> {
    if keys.is_empty() || keys.len() > 6 {
        return Err("Key combo must contain 1..=6 keys.".to_string());
    }
    let repeat = times.clamp(1, 20) as usize;
    let mut modifiers = Vec::new();
    let mut main_keys = Vec::new();
    for tok in keys {
        let code = map_key_to_evdev(tok)
            .ok_or_else(|| format!("Unsupported evdev key token \"{tok}\"."))?;
        if is_modifier_evdev(code) {
            if !modifiers.contains(&code) {
                modifiers.push(code);
            }
        } else {
            main_keys.push(code);
        }
    }

    let mut events = Vec::new();
    if main_keys.is_empty() {
        for _ in 0..repeat {
            for &m in &modifiers {
                events.push(InputEvent {
                    time: Timeval::default(),
                    ev_type: EV_KEY,
                    code: m,
                    value: 1,
                });
                events.push(InputEvent {
                    time: Timeval::default(),
                    ev_type: EV_SYN,
                    code: SYN_REPORT,
                    value: 0,
                });
            }
            for &m in modifiers.iter().rev() {
                events.push(InputEvent {
                    time: Timeval::default(),
                    ev_type: EV_KEY,
                    code: m,
                    value: 0,
                });
                events.push(InputEvent {
                    time: Timeval::default(),
                    ev_type: EV_SYN,
                    code: SYN_REPORT,
                    value: 0,
                });
            }
        }
        return Ok(events);
    }

    for &m in &modifiers {
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_KEY,
            code: m,
            value: 1,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_SYN,
            code: SYN_REPORT,
            value: 0,
        });
    }
    for _ in 0..repeat {
        for &k in &main_keys {
            events.push(InputEvent {
                time: Timeval::default(),
                ev_type: EV_KEY,
                code: k,
                value: 1,
            });
            events.push(InputEvent {
                time: Timeval::default(),
                ev_type: EV_SYN,
                code: SYN_REPORT,
                value: 0,
            });
            events.push(InputEvent {
                time: Timeval::default(),
                ev_type: EV_KEY,
                code: k,
                value: 0,
            });
            events.push(InputEvent {
                time: Timeval::default(),
                ev_type: EV_SYN,
                code: SYN_REPORT,
                value: 0,
            });
        }
    }
    for &m in modifiers.iter().rev() {
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_KEY,
            code: m,
            value: 0,
        });
        events.push(InputEvent {
            time: Timeval::default(),
            ev_type: EV_SYN,
            code: SYN_REPORT,
            value: 0,
        });
    }
    Ok(events)
}

/// Checks whether `/dev/uinput` is present and writable without creating a device.
pub fn is_uinput_writable() -> bool {
    #[cfg(target_os = "linux")]
    {
        OpenOptions::new()
            .write(true)
            .custom_flags(O_NONBLOCK | O_CLOEXEC)
            .open("/dev/uinput")
            .is_ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Lazy kernel `/dev/uinput` virtual absolute pointer + keyboard device.
pub struct UinputDevice {
    file: Option<File>,
    created: bool,
}

impl UinputDevice {
    pub fn new() -> Self {
        Self {
            file: None,
            created: false,
        }
    }

    #[cfg(target_os = "linux")]
    fn ensure_open(&mut self) -> Result<&mut File, String> {
        if self.file.is_some() {
            return Ok(self.file.as_mut().unwrap());
        }
        let file = OpenOptions::new()
            .write(true)
            .custom_flags(O_NONBLOCK | O_CLOEXEC)
            .open("/dev/uinput")
            .map_err(|e| format!("Failed to open /dev/uinput: {e}"))?;
        let fd = file.as_raw_fd();

        unsafe {
            for ev in [EV_SYN as i32, EV_KEY as i32, EV_REL as i32, EV_ABS as i32] {
                if ioctl(fd, UI_SET_EVBIT, ev) < 0 {
                    return Err(format!("uinput UI_SET_EVBIT({ev}) failed"));
                }
            }
            for btn in [BTN_LEFT, BTN_RIGHT, BTN_MIDDLE] {
                if ioctl(fd, UI_SET_KEYBIT, btn as i32) < 0 {
                    return Err(format!("uinput UI_SET_KEYBIT({btn}) failed"));
                }
            }
            for key in 1u16..=127u16 {
                let _ = ioctl(fd, UI_SET_KEYBIT, key as i32);
            }
            if ioctl(fd, UI_SET_RELBIT, REL_WHEEL as i32) < 0 {
                return Err("uinput UI_SET_RELBIT(REL_WHEEL) failed".to_string());
            }
            for axis in [ABS_X, ABS_Y] {
                if ioctl(fd, UI_SET_ABSBIT, axis as i32) < 0 {
                    return Err(format!("uinput UI_SET_ABSBIT({axis}) failed"));
                }
                let abs = UinputAbsSetup {
                    code: axis,
                    _pad: 0,
                    absinfo: InputAbsInfo {
                        value: 0,
                        minimum: 0,
                        maximum: UINPUT_ABS_MAX,
                        fuzz: 0,
                        flat: 0,
                        resolution: 0,
                    },
                };
                if ioctl(fd, UI_ABS_SETUP, &abs as *const UinputAbsSetup) < 0 {
                    return Err(format!("uinput UI_ABS_SETUP({axis}) failed"));
                }
            }

            let mut name = [0u8; 80];
            let label = b"Astra Navi Virtual HID";
            name[..label.len()].copy_from_slice(label);
            let setup = UinputSetup {
                id: InputId {
                    bustype: BUS_VIRTUAL,
                    vendor: 0x1d6b,
                    product: 0x0104,
                    version: 1,
                },
                name,
                ff_effects_max: 0,
            };
            if ioctl(fd, UI_DEV_SETUP, &setup as *const UinputSetup) < 0 {
                return Err("uinput UI_DEV_SETUP failed".to_string());
            }
            if ioctl(fd, UI_DEV_CREATE) < 0 {
                return Err("uinput UI_DEV_CREATE failed".to_string());
            }
        }

        self.file = Some(file);
        self.created = true;
        Ok(self.file.as_mut().unwrap())
    }

    #[cfg(not(target_os = "linux"))]
    fn ensure_open(&mut self) -> Result<&mut File, String> {
        Err("/dev/uinput is only supported on Linux.".to_string())
    }

    pub fn write_events(&mut self, events: &[InputEvent]) -> Result<(), String> {
        if events.is_empty() {
            return Ok(());
        }
        let file = self.ensure_open()?;
        let byte_len = std::mem::size_of_val(events);
        let bytes = unsafe { std::slice::from_raw_parts(events.as_ptr() as *const u8, byte_len) };
        file.write_all(bytes)
            .map_err(|e| format!("uinput write failed: {e}"))
    }

    pub fn destroy(&mut self) {
        #[cfg(target_os = "linux")]
        if let Some(file) = self.file.take() {
            if self.created {
                unsafe {
                    let _ = ioctl(file.as_raw_fd(), UI_DEV_DESTROY);
                }
            }
        }
        self.created = false;
    }
}

impl Drop for UinputDevice {
    fn drop(&mut self) {
        self.destroy();
    }
}

// ---------- Wayland XDG RemoteDesktop `ConnectToEIS` + `libei` Wire Protocol Client ----------

/// `libei` 1.x sender protocol object IDs and opcodes (freedesktop.org/libei).
pub const EIS_HANDSHAKE_OBJECT_ID: u64 = 0;
pub const EIS_OPCODE_HANDSHAKE_VERSION: u32 = 0;
pub const EIS_OPCODE_HANDSHAKE_FINISH: u32 = 1;
pub const EIS_OPCODE_HANDSHAKE_CONTEXT_TYPE: u32 = 2;
pub const EIS_OPCODE_HANDSHAKE_NAME: u32 = 3;
pub const EIS_OPCODE_HANDSHAKE_INTERFACE_VERSION: u32 = 4;
pub const EIS_CONTEXT_TYPE_SENDER: u32 = 2;

pub const EIS_OPCODE_DEVICE_START_EMULATING: u32 = 1;
pub const EIS_OPCODE_DEVICE_STOP_EMULATING: u32 = 2;
pub const EIS_OPCODE_DEVICE_FRAME: u32 = 3;
pub const EIS_OPCODE_POINTER_ABS_MOTION: u32 = 1;
pub const EIS_OPCODE_BUTTON_EVENT: u32 = 1;
pub const EIS_OPCODE_SCROLL_DISCRETE: u32 = 2;
pub const EIS_OPCODE_KEYBOARD_KEY: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EisMessage {
    pub object_id: u64,
    pub opcode: u32,
    pub payload: Vec<u8>,
}

/// Encodes a single `libei` wire message: `[object_id: u64][length: u32][opcode: u32][payload]`.
pub fn encode_eis_message(object_id: u64, opcode: u32, payload: &[u8]) -> Result<Vec<u8>, String> {
    let total_len = 16usize
        .checked_add(payload.len())
        .ok_or_else(|| "EIS message length overflow".to_string())?;
    if total_len > MAX_EIS_FRAME_BYTES || total_len % 4 != 0 {
        return Err(format!(
            "Invalid EIS message length ({total_len} bytes; must be 4-byte aligned <= {MAX_EIS_FRAME_BYTES})."
        ));
    }
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&object_id.to_ne_bytes());
    out.extend_from_slice(&(total_len as u32).to_ne_bytes());
    out.extend_from_slice(&opcode.to_ne_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Decodes one `libei` wire message with strict length validation before allocating.
pub fn read_eis_message<R: Read>(reader: &mut R) -> Result<EisMessage, String> {
    let mut hdr = [0u8; 16];
    reader
        .read_exact(&mut hdr)
        .map_err(|e| format!("EIS header read failed: {e}"))?;
    let object_id = u64::from_ne_bytes(hdr[0..8].try_into().unwrap());
    let total_len = u32::from_ne_bytes(hdr[8..12].try_into().unwrap()) as usize;
    let opcode = u32::from_ne_bytes(hdr[12..16].try_into().unwrap());
    if total_len < 16 || total_len > MAX_EIS_FRAME_BYTES || total_len % 4 != 0 {
        return Err(format!("EIS frame length out of bounds: {total_len}"));
    }
    let payload_len = total_len - 16;
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader
            .read_exact(&mut payload)
            .map_err(|e| format!("EIS payload read failed: {e}"))?;
    }
    Ok(EisMessage {
        object_id,
        opcode,
        payload,
    })
}

fn encode_eis_string(s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let len_with_nul = bytes.len() + 1;
    let padded = (len_with_nul + 3) & !3;
    let mut out = Vec::with_capacity(4 + padded);
    out.extend_from_slice(&(len_with_nul as u32).to_ne_bytes());
    out.extend_from_slice(bytes);
    out.push(0);
    out.resize(4 + padded, 0);
    out
}

/// Builds the D-Bus `org.freedesktop.portal.RemoteDesktop.ConnectToEIS(o, a{sv})` call body.
pub fn encode_connect_to_eis_body(session_handle: &str) -> Result<Vec<u8>, String> {
    if !session_handle.starts_with('/') || session_handle.len() > 256 {
        return Err(format!(
            "Invalid portal session object path \"{session_handle}\"."
        ));
    }
    let mut w = DbusWriter::new();
    w.write_string(session_handle);
    // Empty a{sv} options dict (array byte length = 0, padded to 8-byte dict-entry alignment)
    w.write_u32(0);
    w.align(8);
    Ok(w.into_bytes())
}

/// Receives bytes + an optional `SCM_RIGHTS` Unix file descriptor (used by D-Bus `ConnectToEIS`).
#[cfg(target_os = "linux")]
pub fn recv_fd_with_payload(stream: &UnixStream, buf: &mut [u8]) -> io::Result<(usize, Option<RawFd>)> {
    let mut iov = IoVec {
        iov_base: buf.as_mut_ptr(),
        iov_len: buf.len(),
    };
    let mut cmsg_space = [0u8; 64];
    let mut msg = MsgHdr {
        msg_name: std::ptr::null_mut(),
        msg_namelen: 0,
        msg_iov: &mut iov as *mut IoVec,
        msg_iovlen: 1,
        msg_control: cmsg_space.as_mut_ptr(),
        msg_controllen: cmsg_space.len(),
        msg_flags: 0,
    };
    let n = unsafe { recvmsg(stream.as_raw_fd(), &mut msg as *mut MsgHdr, MSG_CMSG_CLOEXEC) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut received_fd: Option<RawFd> = None;
    let hdr_size = std::mem::size_of::<CMsgHdr>();
    if msg.msg_controllen >= hdr_size + std::mem::size_of::<RawFd>() {
        let chdr = unsafe { &*(cmsg_space.as_ptr() as *const CMsgHdr) };
        if chdr.cmsg_level == SOL_SOCKET
            && chdr.cmsg_type == SCM_RIGHTS
            && chdr.cmsg_len >= hdr_size + std::mem::size_of::<RawFd>()
        {
            let fd_ptr = unsafe { cmsg_space.as_ptr().add(hdr_size) as *const RawFd };
            let fd = unsafe { std::ptr::read_unaligned(fd_ptr) };
            if fd >= 0 {
                received_fd = Some(fd);
            }
        }
    }
    Ok((n as usize, received_fd))
}

/// Sends bytes + a `SCM_RIGHTS` Unix file descriptor over a Unix stream socket.
#[cfg(all(target_os = "linux", test))]
pub fn send_fd_with_payload(stream: &UnixStream, payload: &[u8], fd: RawFd) -> io::Result<usize> {
    let mut iov = IoVec {
        iov_base: payload.as_ptr() as *mut u8,
        iov_len: payload.len(),
    };
    let hdr_size = std::mem::size_of::<CMsgHdr>();
    let fd_size = std::mem::size_of::<RawFd>();
    let align = std::mem::size_of::<usize>();
    let cmsg_space_len = ((hdr_size + fd_size) + align - 1) & !(align - 1);
    let mut cmsg_space = vec![0u8; cmsg_space_len];
    let chdr = CMsgHdr {
        cmsg_len: hdr_size + fd_size,
        cmsg_level: SOL_SOCKET,
        cmsg_type: SCM_RIGHTS,
    };
    unsafe {
        std::ptr::write(cmsg_space.as_mut_ptr() as *mut CMsgHdr, chdr);
        std::ptr::write_unaligned(cmsg_space.as_mut_ptr().add(hdr_size) as *mut RawFd, fd);
    }
    let msg = MsgHdr {
        msg_name: std::ptr::null_mut(),
        msg_namelen: 0,
        msg_iov: &mut iov as *mut IoVec,
        msg_iovlen: 1,
        msg_control: cmsg_space.as_mut_ptr(),
        msg_controllen: cmsg_space.len(),
        msg_flags: 0,
    };
    let n = unsafe { sendmsg(stream.as_raw_fd(), &msg as *const MsgHdr, 0) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(n as usize)
}

/// Probes whether Wayland XDG Portal `RemoteDesktop.ConnectToEIS` (v2+) or `ASTRA_EIS_SOCKET` is reachable.
pub fn probe_wayland_eis_available() -> bool {
    if let Ok(sock) = env::var("ASTRA_EIS_SOCKET") {
        let trimmed = sock.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            return true;
        }
    }
    let is_wayland = env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false);
    if !is_wayland {
        return false;
    }
    let session_addr = env::var("DBUS_SESSION_BUS_ADDRESS").ok().or_else(|| {
        env::var("XDG_RUNTIME_DIR")
            .ok()
            .map(|d| format!("unix:path={d}/bus"))
    });
    let Some(addr) = session_addr else {
        return false;
    };
    let Some(DbusEndpoint::Path(path)) = parse_dbus_address(&addr) else {
        return false;
    };
    if !Path::new(&path).exists() {
        return false;
    }
    // Check live org.freedesktop.portal.RemoteDesktop version >= 2 (introduces ConnectToEIS)
    probe_remote_desktop_portal_version(&addr)
        .map(|ver| ver >= 2)
        .unwrap_or(false)
}

fn probe_remote_desktop_portal_version(session_bus_addr: &str) -> Result<u32, String> {
    let mut conn = crate::atspi::DbusConnection::connect(session_bus_addr)?;
    let mut body = DbusWriter::new();
    body.write_string("org.freedesktop.portal.RemoteDesktop");
    body.write_string("version");
    let reply = conn.call(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.DBus.Properties",
        "Get",
        "ss",
        &body.into_bytes(),
    )?;
    let mut r = DbusReader::new(&reply.body, reply.is_be);
    let sig = r.read_signature()?;
    if sig == "u" {
        r.read_u32()
    } else {
        Err(format!("Unexpected RemoteDesktop.version signature: {sig}"))
    }
}

/// Active `libei` sender session connected over an EIS Unix domain socket (from `ConnectToEIS` or `ASTRA_EIS_SOCKET`).
pub struct EisClient {
    stream: UnixStream,
    device_id: u64,
    pointer_abs_id: u64,
    button_id: u64,
    scroll_id: u64,
    keyboard_id: u64,
    serial: u32,
    emulating: bool,
}

impl EisClient {
    /// Connects to a Wayland EIS Unix socket path and performs the `libei` v1 sender handshake.
    pub fn connect_unix_path(path: &str) -> Result<Self, String> {
        let stream = UnixStream::connect(path)
            .map_err(|e| format!("EIS socket connect {path} failed: {e}"))?;
        Self::from_stream(stream)
    }

    /// Calls `org.freedesktop.portal.RemoteDesktop.ConnectToEIS` over the session D-Bus socket
    /// with `NEGOTIATE_UNIX_FD`, receives the compositor EIS fd via `SCM_RIGHTS`, and handshakes `libei`.
    #[cfg(target_os = "linux")]
    pub fn connect_via_portal_session(
        session_bus_addr: &str,
        session_handle: &str,
    ) -> Result<Self, String> {
        let ep = parse_dbus_address(session_bus_addr)
            .ok_or_else(|| format!("Invalid session D-Bus address \"{session_bus_addr}\"."))?;
        let mut stream = match ep {
            DbusEndpoint::Path(p) => {
                UnixStream::connect(&p).map_err(|e| format!("D-Bus connect {p} failed: {e}"))?
            }
            DbusEndpoint::Abstract(_) => {
                return Err("Portal ConnectToEIS requires a path-backed session D-Bus socket.".to_string());
            }
        };
        let _ = stream.set_read_timeout(Some(EIS_IO_TIMEOUT));
        let _ = stream.set_write_timeout(Some(EIS_IO_TIMEOUT));

        // 1) SASL EXTERNAL + NEGOTIATE_UNIX_FD
        stream
            .write_all(b"\0AUTH EXTERNAL \r\nNEGOTIATE_UNIX_FD\r\nBEGIN\r\n")
            .map_err(|e| format!("D-Bus portal SASL write failed: {e}"))?;
        stream
            .flush()
            .map_err(|e| format!("D-Bus portal SASL flush failed: {e}"))?;

        let mut sasl_buf = [0u8; 256];
        let n = stream
            .read(&mut sasl_buf)
            .map_err(|e| format!("D-Bus portal SASL read failed: {e}"))?;
        let sasl_reply = String::from_utf8_lossy(&sasl_buf[..n]);
        if !sasl_reply.contains("OK ") || !sasl_reply.contains("AGREE_UNIX_FD") {
            return Err("Session D-Bus did not agree to NEGOTIATE_UNIX_FD for ConnectToEIS.".to_string());
        }

        // 2) Send org.freedesktop.DBus.Hello + RemoteDesktop.ConnectToEIS(o, a{sv})
        let body = encode_connect_to_eis_body(session_handle)?;
        let mut fields = DbusWriter::new();
        let write_field = |w: &mut DbusWriter, code: u8, sig: &str, val: &str| {
            w.align(8);
            w.write_u8(code);
            w.write_signature(sig);
            if sig == "g" {
                w.write_signature(val);
            } else {
                w.write_string(val);
            }
        };
        write_field(&mut fields, 1, "o", "/org/freedesktop/portal/desktop");
        write_field(&mut fields, 2, "s", "org.freedesktop.portal.RemoteDesktop");
        write_field(&mut fields, 3, "s", "ConnectToEIS");
        write_field(&mut fields, 6, "s", "org.freedesktop.portal.Desktop");
        write_field(&mut fields, 8, "g", "oa{sv}");
        let fields_bytes = fields.into_bytes();

        let mut msg = DbusWriter::new();
        msg.write_u8(b'l');
        msg.write_u8(1); // METHOD_CALL
        msg.write_u8(0);
        msg.write_u8(1);
        msg.write_u32(body.len() as u32);
        msg.write_u32(1);
        msg.write_u32(fields_bytes.len() as u32);
        let mut raw = msg.into_bytes();
        raw.extend_from_slice(&fields_bytes);
        let pad = (8 - (raw.len() % 8)) % 8;
        raw.resize(raw.len() + pad, 0);
        raw.extend_from_slice(&body);
        stream
            .write_all(&raw)
            .map_err(|e| format!("ConnectToEIS write failed: {e}"))?;
        stream
            .flush()
            .map_err(|e| format!("ConnectToEIS flush failed: {e}"))?;

        let mut reply_buf = [0u8; 4096];
        let (_rn, maybe_fd) = recv_fd_with_payload(&stream, &mut reply_buf)
            .map_err(|e| format!("ConnectToEIS SCM_RIGHTS recv failed: {e}"))?;
        let eis_fd = maybe_fd
            .ok_or_else(|| "RemoteDesktop.ConnectToEIS reply did not include a Unix FD.".to_string())?;
        Self::from_raw_fd(eis_fd)
    }

    /// Takes ownership of an EIS file descriptor returned by D-Bus `RemoteDesktop.ConnectToEIS`.
    #[cfg(target_os = "linux")]
    pub fn from_raw_fd(fd: RawFd) -> Result<Self, String> {
        if fd < 0 {
            return Err("Invalid EIS file descriptor.".to_string());
        }
        let stream = unsafe { UnixStream::from_raw_fd(fd) };
        Self::from_stream(stream)
    }

    pub fn from_stream(stream: UnixStream) -> Result<Self, String> {
        let _ = stream.set_read_timeout(Some(EIS_IO_TIMEOUT));
        let _ = stream.set_write_timeout(Some(EIS_IO_TIMEOUT));
        let mut client = Self {
            stream,
            device_id: 1,
            pointer_abs_id: 2,
            button_id: 3,
            scroll_id: 4,
            keyboard_id: 5,
            serial: 1,
            emulating: false,
        };
        client.perform_handshake()?;
        Ok(client)
    }

    fn send_msg(&mut self, object_id: u64, opcode: u32, payload: &[u8]) -> Result<(), String> {
        let raw = encode_eis_message(object_id, opcode, payload)?;
        self.stream
            .write_all(&raw)
            .map_err(|e| format!("EIS write failed: {e}"))?;
        self.stream
            .flush()
            .map_err(|e| format!("EIS flush failed: {e}"))
    }

    fn perform_handshake(&mut self) -> Result<(), String> {
        // 1) Read server handshake_version(version: u32)
        let hello = read_eis_message(&mut self.stream)?;
        if hello.object_id != EIS_HANDSHAKE_OBJECT_ID || hello.opcode != EIS_OPCODE_HANDSHAKE_VERSION
        {
            return Err(format!(
                "Unexpected EIS server handshake opcode {} on object {}",
                hello.opcode, hello.object_id
            ));
        }

        // 2) Send client handshake_version(1), context_type(sender=2), name, interface_versions, finish
        self.send_msg(
            EIS_HANDSHAKE_OBJECT_ID,
            EIS_OPCODE_HANDSHAKE_VERSION,
            &1u32.to_ne_bytes(),
        )?;
        self.send_msg(
            EIS_HANDSHAKE_OBJECT_ID,
            EIS_OPCODE_HANDSHAKE_CONTEXT_TYPE,
            &EIS_CONTEXT_TYPE_SENDER.to_ne_bytes(),
        )?;
        let name_payload = encode_eis_string("astra-navi-linux-hands");
        self.send_msg(
            EIS_HANDSHAKE_OBJECT_ID,
            EIS_OPCODE_HANDSHAKE_NAME,
            &name_payload,
        )?;
        for iface in [
            "ei_connection",
            "ei_seat",
            "ei_device",
            "ei_pointer_absolute",
            "ei_button",
            "ei_scroll",
            "ei_keyboard",
        ] {
            let mut p = encode_eis_string(iface);
            p.extend_from_slice(&1u32.to_ne_bytes());
            self.send_msg(
                EIS_HANDSHAKE_OBJECT_ID,
                EIS_OPCODE_HANDSHAKE_INTERFACE_VERSION,
                &p,
            )?;
        }
        self.send_msg(EIS_HANDSHAKE_OBJECT_ID, EIS_OPCODE_HANDSHAKE_FINISH, &[])?;

        // 3) Read server connection acknowledgment frame (connection object or ready ack)
        let ack = read_eis_message(&mut self.stream)?;
        if ack.payload.len() >= 16 && ack.opcode == 0 {
            // Optional server-assigned object IDs when provided by EIS peer/mock
            let dev = u64::from_ne_bytes(ack.payload[0..8].try_into().unwrap());
            if dev > 0 {
                self.device_id = dev;
            }
        }
        Ok(())
    }

    fn now_micros() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_micros() as u64)
            .unwrap_or(0)
    }

    fn ensure_emulating(&mut self) -> Result<(), String> {
        if self.emulating {
            return Ok(());
        }
        let mut p = Vec::with_capacity(8);
        p.extend_from_slice(&self.serial.to_ne_bytes());
        p.extend_from_slice(&1u32.to_ne_bytes());
        self.serial = self.serial.wrapping_add(1);
        self.send_msg(self.device_id, EIS_OPCODE_DEVICE_START_EMULATING, &p)?;
        self.emulating = true;
        Ok(())
    }

    fn send_frame(&mut self) -> Result<(), String> {
        let mut p = Vec::with_capacity(12);
        p.extend_from_slice(&self.serial.to_ne_bytes());
        p.extend_from_slice(&Self::now_micros().to_ne_bytes());
        self.serial = self.serial.wrapping_add(1);
        self.send_msg(self.device_id, EIS_OPCODE_DEVICE_FRAME, &p)
    }

    pub fn pointer_move_and_click(
        &mut self,
        abs_x: f32,
        abs_y: f32,
        button: &str,
        clicks: i64,
    ) -> Result<(), String> {
        if !abs_x.is_finite() || !abs_y.is_finite() {
            return Err("EIS pointer coordinates must be finite.".to_string());
        }
        let btn = map_button_to_evdev(button)
            .ok_or_else(|| format!("Unsupported EIS pointer button \"{button}\"."))?;
        self.ensure_emulating()?;

        let mut motion = Vec::with_capacity(8);
        motion.extend_from_slice(&abs_x.to_ne_bytes());
        motion.extend_from_slice(&abs_y.to_ne_bytes());
        self.send_msg(self.pointer_abs_id, EIS_OPCODE_POINTER_ABS_MOTION, &motion)?;
        self.send_frame()?;

        for _ in 0..clicks.clamp(0, 3) {
            let mut down = Vec::with_capacity(8);
            down.extend_from_slice(&(btn as u32).to_ne_bytes());
            down.extend_from_slice(&1u32.to_ne_bytes());
            self.send_msg(self.button_id, EIS_OPCODE_BUTTON_EVENT, &down)?;
            self.send_frame()?;

            let mut up = Vec::with_capacity(8);
            up.extend_from_slice(&(btn as u32).to_ne_bytes());
            up.extend_from_slice(&0u32.to_ne_bytes());
            self.send_msg(self.button_id, EIS_OPCODE_BUTTON_EVENT, &up)?;
            self.send_frame()?;
        }
        Ok(())
    }

    pub fn scroll(&mut self, notches: i64) -> Result<(), String> {
        let clamped = notches.clamp(-20, 20) as i32;
        if clamped == 0 {
            return Ok(());
        }
        self.ensure_emulating()?;
        // libei scroll_discrete uses 120 units per wheel detent
        let mut p = Vec::with_capacity(8);
        p.extend_from_slice(&0i32.to_ne_bytes());
        p.extend_from_slice(&(clamped * 120).to_ne_bytes());
        self.send_msg(self.scroll_id, EIS_OPCODE_SCROLL_DISCRETE, &p)?;
        self.send_frame()
    }

    pub fn key_combo(&mut self, keys: &[String], times: i64) -> Result<(), String> {
        if keys.is_empty() || keys.len() > 6 {
            return Err("EIS key combo must contain 1..=6 keys.".to_string());
        }
        let repeat = times.clamp(1, 20) as usize;
        let mut modifiers = Vec::new();
        let mut main_keys = Vec::new();
        for tok in keys {
            let code = map_key_to_evdev(tok)
                .ok_or_else(|| format!("Unsupported EIS key token \"{tok}\"."))?;
            if is_modifier_evdev(code) {
                if !modifiers.contains(&code) {
                    modifiers.push(code);
                }
            } else {
                main_keys.push(code);
            }
        }
        self.ensure_emulating()?;

        let send_key = |this: &mut Self, code: u16, state: u32| -> Result<(), String> {
            let mut p = Vec::with_capacity(8);
            p.extend_from_slice(&(code as u32).to_ne_bytes());
            p.extend_from_slice(&state.to_ne_bytes());
            this.send_msg(this.keyboard_id, EIS_OPCODE_KEYBOARD_KEY, &p)?;
            this.send_frame()
        };

        if main_keys.is_empty() {
            for _ in 0..repeat {
                for &m in &modifiers {
                    send_key(self, m, 1)?;
                }
                for &m in modifiers.iter().rev() {
                    send_key(self, m, 0)?;
                }
            }
            return Ok(());
        }

        for &m in &modifiers {
            send_key(self, m, 1)?;
        }
        for _ in 0..repeat {
            for &k in &main_keys {
                send_key(self, k, 1)?;
                send_key(self, k, 0)?;
            }
        }
        for &m in modifiers.iter().rev() {
            send_key(self, m, 0)?;
        }
        Ok(())
    }

    pub fn stop_emulating(&mut self) {
        if !self.emulating {
            return;
        }
        let _ = self.send_msg(
            self.device_id,
            EIS_OPCODE_DEVICE_STOP_EMULATING,
            &self.serial.to_ne_bytes(),
        );
        self.serial = self.serial.wrapping_add(1);
        self.emulating = false;
    }
}

impl Drop for EisClient {
    fn drop(&mut self) {
        self.stop_emulating();
    }
}

// ---------- Unified HID Runtime Status & Dispatcher ----------

#[derive(Debug, Clone)]
pub struct HidCapabilities {
    pub eis_supported: bool,
    pub eis_available: bool,
    pub uinput_supported: bool,
    pub uinput_writable: bool,
    pub has_xdotool: bool,
    pub has_wtype: bool,
    pub preferred_backend: &'static str,
    pub can_input: bool,
}

pub fn probe_hid_capabilities() -> HidCapabilities {
    let eis_available = probe_wayland_eis_available();
    let uinput_writable = is_uinput_writable();
    let has_xdotool = has_binary("xdotool");
    let has_wtype = has_binary("wtype");
    let has_ydotool = has_binary("ydotool");
    let preferred_backend = if eis_available {
        "wayland-eis"
    } else if uinput_writable {
        "uinput"
    } else if has_xdotool {
        "xdotool"
    } else if has_wtype {
        "wtype"
    } else if has_ydotool {
        "ydotool"
    } else {
        "none"
    };
    HidCapabilities {
        eis_supported: true,
        eis_available,
        uinput_supported: true,
        uinput_writable,
        has_xdotool,
        has_wtype,
        preferred_backend,
        can_input: eis_available || uinput_writable || has_xdotool || has_wtype || has_ydotool,
    }
}

pub struct NativeHidSession {
    eis: Option<EisClient>,
    uinput: UinputDevice,
}

impl NativeHidSession {
    pub fn new() -> Self {
        Self {
            eis: None,
            uinput: UinputDevice::new(),
        }
    }

    fn try_ensure_eis(&mut self) -> Option<&mut EisClient> {
        if self.eis.is_some() {
            return self.eis.as_mut();
        }
        if let Ok(sock_path) = env::var("ASTRA_EIS_SOCKET") {
            let trimmed = sock_path.trim();
            if !trimmed.is_empty() {
                if let Ok(client) = EisClient::connect_unix_path(trimmed) {
                    self.eis = Some(client);
                    return self.eis.as_mut();
                }
            }
        }
        #[cfg(target_os = "linux")]
        if let Ok(session_handle) = env::var("ASTRA_EIS_SESSION_HANDLE") {
            let trimmed = session_handle.trim();
            if !trimmed.is_empty() {
                let bus = env::var("DBUS_SESSION_BUS_ADDRESS").ok().or_else(|| {
                    env::var("XDG_RUNTIME_DIR")
                        .ok()
                        .map(|d| format!("unix:path={d}/bus"))
                });
                if let Some(bus_addr) = bus {
                    if let Ok(client) = EisClient::connect_via_portal_session(&bus_addr, trimmed) {
                        self.eis = Some(client);
                        return self.eis.as_mut();
                    }
                }
            }
        }
        None
    }

    /// Dispatches pointer move+click via Wayland EIS -> `/dev/uinput`. Returns `Ok(backend_name)` or `Err`.
    pub fn pointer(
        &mut self,
        x_norm: f64,
        y_norm: f64,
        screen_w: f64,
        screen_h: f64,
        button: &str,
        clicks: i64,
    ) -> Result<&'static str, String> {
        if let Some(eis) = self.try_ensure_eis() {
            let abs_x = (x_norm.clamp(0.0, 1.0) * screen_w) as f32;
            let abs_y = (y_norm.clamp(0.0, 1.0) * screen_h) as f32;
            if eis.pointer_move_and_click(abs_x, abs_y, button, clicks).is_ok() {
                return Ok("wayland-eis");
            }
            self.eis = None;
        }
        if is_uinput_writable() {
            let events = build_uinput_pointer_events(x_norm, y_norm, button, clicks)?;
            self.uinput.write_events(&events)?;
            return Ok("uinput");
        }
        Err("Neither Wayland EIS nor writable /dev/uinput is available.".to_string())
    }

    /// Dispatches scroll notches via Wayland EIS -> `/dev/uinput`.
    pub fn scroll(&mut self, notches: i64) -> Result<&'static str, String> {
        if let Some(eis) = self.try_ensure_eis() {
            if eis.scroll(notches).is_ok() {
                return Ok("wayland-eis");
            }
            self.eis = None;
        }
        if is_uinput_writable() {
            let events = build_uinput_scroll_events(notches);
            self.uinput.write_events(&events)?;
            return Ok("uinput");
        }
        Err("Neither Wayland EIS nor writable /dev/uinput is available.".to_string())
    }

    /// Dispatches key combo via Wayland EIS -> `/dev/uinput`.
    pub fn key(&mut self, keys: &[String], times: i64) -> Result<&'static str, String> {
        if let Some(eis) = self.try_ensure_eis() {
            if eis.key_combo(keys, times).is_ok() {
                return Ok("wayland-eis");
            }
            self.eis = None;
        }
        if is_uinput_writable() {
            let events = build_uinput_key_events(keys, times)?;
            self.uinput.write_events(&events)?;
            return Ok("uinput");
        }
        Err("Neither Wayland EIS nor writable /dev/uinput is available.".to_string())
    }

    pub fn release_all(&mut self) {
        if let Some(mut eis) = self.eis.take() {
            eis.stop_emulating();
        }
        self.uinput.destroy();
    }
}

impl Drop for NativeHidSession {
    fn drop(&mut self) {
        self.release_all();
    }
}

/// Closes a raw FD safely (helper for SCM_RIGHTS tests/cleanup).
#[cfg(target_os = "linux")]
#[allow(dead_code)]
pub fn close_raw_fd(fd: RawFd) {
    if fd >= 0 {
        unsafe {
            let _ = close(fd);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::net::UnixListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    #[test]
    fn uinput_struct_sizes_and_event_sequences_match_linux_abi() {
        // On 64-bit Linux, input_event is 24 bytes (16B timeval + 2B type + 2B code + 4B value).
        #[cfg(target_pointer_width = "64")]
        assert_eq!(std::mem::size_of::<InputEvent>(), 24);
        assert_eq!(std::mem::size_of::<UinputSetup>(), 92);
        assert_eq!(std::mem::size_of::<UinputAbsSetup>(), 28);

        let ptr_events = build_uinput_pointer_events(0.5, 0.25, "left", 1).unwrap();
        // Move (ABS_X, ABS_Y, SYN) + click down (KEY, SYN) + click up (KEY, SYN) = 7 events
        assert_eq!(ptr_events.len(), 7);
        assert_eq!(ptr_events[0].ev_type, EV_ABS);
        assert_eq!(ptr_events[0].code, ABS_X);
        assert_eq!(ptr_events[0].value, 32768);
        assert_eq!(ptr_events[1].code, ABS_Y);
        assert_eq!(ptr_events[1].value, 16384);
        assert_eq!(ptr_events[3].code, BTN_LEFT);
        assert_eq!(ptr_events[3].value, 1);
        assert_eq!(ptr_events[5].code, BTN_LEFT);
        assert_eq!(ptr_events[5].value, 0);

        // Non-finite pointer coords rejected fail-closed
        assert!(build_uinput_pointer_events(f64::NAN, 0.5, "left", 1).is_err());
        assert!(build_uinput_pointer_events(0.5, 0.5, "invalid", 1).is_err());

        // Key combo holds modifiers, taps main key, releases modifiers in reverse order
        let key_events = build_uinput_key_events(
            &["ctrl".to_string(), "shift".to_string(), "s".to_string()],
            1,
        )
        .unwrap();
        let key_only: Vec<(u16, i32)> = key_events
            .iter()
            .filter(|e| e.ev_type == EV_KEY)
            .map(|e| (e.code, e.value))
            .collect();
        assert_eq!(
            key_only,
            vec![
                (KEY_LEFTCTRL, 1),
                (KEY_LEFTSHIFT, 1),
                (KEY_S, 1),
                (KEY_S, 0),
                (KEY_LEFTSHIFT, 0),
                (KEY_LEFTCTRL, 0),
            ]
        );

        // Scroll positive = down -> evdev REL_WHEEL value = -1
        let scroll = build_uinput_scroll_events(3);
        assert_eq!(scroll.len(), 6);
        assert_eq!(scroll[0].ev_type, EV_REL);
        assert_eq!(scroll[0].code, REL_WHEEL);
        assert_eq!(scroll[0].value, -1);
    }

    #[test]
    fn encodes_connect_to_eis_dbus_call_and_validates_session_handle() {
        let body = encode_connect_to_eis_body("/org/freedesktop/portal/desktop/session/1_42/astra")
            .expect("valid session handle");
        assert!(body.len() >= 56);
        assert!(encode_connect_to_eis_body("relative/bad/path").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn passes_unix_fd_over_scm_rights_for_connect_to_eis() {
        let (a, b) = UnixStream::pair().expect("unix stream pair");
        let (tx_eis, rx_eis) = UnixStream::pair().expect("eis socket pair");
        send_fd_with_payload(&a, b"EIS_FD", rx_eis.as_raw_fd()).expect("send SCM_RIGHTS fd");
        let mut buf = [0u8; 16];
        let (n, maybe_fd) = recv_fd_with_payload(&b, &mut buf).expect("recv SCM_RIGHTS fd");
        assert_eq!(&buf[..n], b"EIS_FD");
        let passed_fd = maybe_fd.expect("received SCM_RIGHTS file descriptor");
        assert!(passed_fd >= 0);

        // Verify the passed FD is actually connected to tx_eis!
        let mut passed_stream = unsafe { UnixStream::from_raw_fd(passed_fd) };
        let mut tx = tx_eis;
        tx.write_all(b"ping-eis").unwrap();
        let mut check = [0u8; 8];
        passed_stream.read_exact(&mut check).unwrap();
        assert_eq!(&check, b"ping-eis");
    }

    #[test]
    fn wayland_eis_client_completes_handshake_and_dispatches_pointer_scroll_and_keys_over_unix_socket() {
        let sock_path = format!(
            "/tmp/astra-eis-test-{}-{}.sock",
            std::process::id(),
            EisClient::now_micros()
        );
        let _ = fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path).expect("bind mock EIS unix socket");
        let received: Arc<Mutex<Vec<EisMessage>>> = Arc::new(Mutex::new(Vec::new()));
        let rec_clone = Arc::clone(&received);

        let server = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            // Server initiates with handshake_version(1)
            let hello = encode_eis_message(
                EIS_HANDSHAKE_OBJECT_ID,
                EIS_OPCODE_HANDSHAKE_VERSION,
                &1u32.to_ne_bytes(),
            )
            .unwrap();
            stream.write_all(&hello).unwrap();
            stream.flush().unwrap();

            // Read until client sends handshake finish
            loop {
                let Ok(msg) = read_eis_message(&mut stream) else {
                    break;
                };
                let is_finish =
                    msg.object_id == EIS_HANDSHAKE_OBJECT_ID && msg.opcode == EIS_OPCODE_HANDSHAKE_FINISH;
                rec_clone.lock().unwrap().push(msg);
                if is_finish {
                    // Send connection ack with device_id = 10
                    let mut ack_payload = Vec::new();
                    ack_payload.extend_from_slice(&10u64.to_ne_bytes());
                    ack_payload.extend_from_slice(&1u64.to_ne_bytes());
                    let ack = encode_eis_message(0, 0, &ack_payload).unwrap();
                    stream.write_all(&ack).unwrap();
                    stream.flush().unwrap();
                    break;
                }
            }

            // Read emulated HID events until EOF
            while let Ok(msg) = read_eis_message(&mut stream) {
                rec_clone.lock().unwrap().push(msg);
            }
        });

        let mut client = EisClient::connect_unix_path(&sock_path).expect("EIS handshake");
        client
            .pointer_move_and_click(1920.0, 1080.0, "left", 1)
            .expect("EIS pointer click");
        client.scroll(2).expect("EIS scroll");
        client
            .key_combo(&["ctrl".to_string(), "s".to_string()], 1)
            .expect("EIS key combo");
        drop(client);

        let _ = server.join();
        let _ = fs::remove_file(&sock_path);

        let msgs = received.lock().unwrap();
        // Handshake messages + start_emulating + pointer_abs + button down/up + scroll + keys + stop_emulating
        assert!(msgs.iter().any(|m| m.opcode == EIS_OPCODE_HANDSHAKE_CONTEXT_TYPE));
        assert!(msgs.iter().any(|m| m.opcode == EIS_OPCODE_HANDSHAKE_FINISH));
        assert!(msgs.iter().any(|m| m.object_id == 10 && m.opcode == EIS_OPCODE_DEVICE_START_EMULATING));
        assert!(msgs.iter().any(|m| m.object_id == 2 && m.opcode == EIS_OPCODE_POINTER_ABS_MOTION));
        assert_eq!(
            msgs.iter()
                .filter(|m| m.object_id == 3 && m.opcode == EIS_OPCODE_BUTTON_EVENT)
                .count(),
            2
        );
        assert!(msgs.iter().any(|m| m.object_id == 4 && m.opcode == EIS_OPCODE_SCROLL_DISCRETE));
        assert_eq!(
            msgs.iter()
                .filter(|m| m.object_id == 5 && m.opcode == EIS_OPCODE_KEYBOARD_KEY)
                .count(),
            4
        );
        assert!(msgs.iter().any(|m| m.object_id == 10 && m.opcode == EIS_OPCODE_DEVICE_STOP_EMULATING));
    }
}
