//! Les bureaux virtuels de Windows : une fenêtre s'ouvre sur celui de son projet.
//!
//! Windows fait naître une fenêtre sur le bureau du moment, et **y emmène
//! l'humain** quand on donne la main à une fenêtre posée sur un autre. Quelqu'un
//! qui range un projet par bureau perdait donc sa place à chaque lien ouvert.
//!
//! Seule l'interface publique sert (`IVirtualDesktopManager`). Elle lit le bureau
//! de n'importe quelle fenêtre, mais ne déplace que celles de son processus.
//! Ailleurs que sous Windows, tout est « ici » et rien ne bouge.

#[cfg(windows)]
mod os {
    use std::time::Duration;

    use tauri::Window;
    use windows::core::GUID;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    /// Un bureau.
    pub type Desk = GUID;

    /// Sur un fil à nous : on ne sait pas comment celui de l'appelant a préparé COM.
    fn ask<R: Send + 'static>(f: impl FnOnce(&IVirtualDesktopManager) -> Option<R> + Send + 'static) -> Option<R> {
        std::thread::spawn(move || unsafe {
            let ready = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let done = CoCreateInstance::<_, IVirtualDesktopManager>(&VirtualDesktopManager, None, CLSCTX_ALL).ok().and_then(|m| f(&m));
            if ready {
                CoUninitialize();
            }
            done
        })
        .join()
        .ok()
        .flatten()
    }

    pub fn of(h: isize) -> Option<Desk> {
        ask(move |m| unsafe { m.GetWindowDesktopId(HWND(h as _)).ok() }).filter(|d| *d != GUID::zeroed())
    }

    /// Sans réponse, oui : on se comporte comme s'il n'y avait qu'un bureau.
    pub fn here(h: isize) -> bool {
        ask(move |m| unsafe { m.IsWindowOnCurrentVirtualDesktop(HWND(h as _)).ok() }).is_none_or(|b| b.as_bool())
    }

    /// Une fenêtre qui vient de paraître n'est pas connue tout de suite : on insiste.
    pub fn send(h: isize, to: Desk) -> bool {
        ask(move |m| unsafe {
            for _ in 0..40 {
                if m.MoveWindowToDesktop(HWND(h as _), &to).is_ok() && m.GetWindowDesktopId(HWND(h as _)).is_ok_and(|d| d == to) {
                    return Some(());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            None
        })
        .is_some()
    }

    /// Le bureau de la fenêtre où l'humain vient de faire un geste.
    pub fn front() -> Option<Desk> {
        of(unsafe { GetForegroundWindow() }.0 as isize)
    }

    pub fn handle(w: &Window) -> Option<isize> {
        w.hwnd().ok().map(|h| h.0 as isize)
    }

    /// Voile une fenêtre : affichée pour Windows, pas à l'écran.
    pub fn veil(h: isize, on: bool) {
        let on = i32::from(on);
        if let Err(e) = unsafe { DwmSetWindowAttribute(HWND(h as _), DWMWA_CLOAK, &on as *const i32 as *const _, 4) } {
            log::warn!("[bureaux] voile refusé : {e}");
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::*;

        /// Il faut un second bureau virtuel, et on ne le crée pas à la place de
        /// l'humain : `BV_DESK=<guid> cargo test desk -- --ignored`.
        #[test]
        #[ignore]
        fn une_fenetre_part_sur_un_autre_bureau_sans_y_emmener() {
            let hex = std::env::var("BV_DESK").expect("BV_DESK").replace('-', "");
            let to = GUID::from_u128(u128::from_str_radix(&hex, 16).expect("guid"));
            let h = unsafe {
                CreateWindowExW(WS_EX_APPWINDOW, w!("STATIC"), w!("essai bureaux"), WS_OVERLAPPEDWINDOW, 50, 50, 300, 200, None, None, None, None).unwrap()
            };
            let id = h.0 as isize;
            veil(id, true);
            unsafe { let _ = ShowWindow(h, SW_SHOWNOACTIVATE); }
            let pump = || unsafe {
                let mut m = MSG::default();
                while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() { DispatchMessageW(&m); }
            };
            pump();
            let front = unsafe { GetForegroundWindow() };
            let job = std::thread::spawn(move || send(id, to));
            while !job.is_finished() { pump(); }
            assert!(job.join().unwrap(), "pas déplacée");
            veil(id, false);
            assert_eq!(of(id), Some(to));
            assert!(!here(id));
            assert_eq!(unsafe { GetForegroundWindow() }, front);
            unsafe { let _ = DestroyWindow(h); }
        }
    }
}

#[cfg(not(windows))]
mod os {
    pub type Desk = u128;
    pub fn of(_: isize) -> Option<Desk> {
        None
    }
    pub fn here(_: isize) -> bool {
        true
    }
    pub fn send(_: isize, _: Desk) -> bool {
        false
    }
    pub fn front() -> Option<Desk> {
        None
    }
    pub fn handle(_: &tauri::Window) -> Option<isize> {
        None
    }
    pub fn veil(_: isize, _: bool) {}
}

pub use os::{front, handle, here, of, send, veil, Desk};

/// L'humain a-t-il cette fenêtre sur le bureau où il est ?
pub fn with_me(w: &tauri::Window) -> bool {
    handle(w).is_none_or(here)
}

/// Le bureau d'un projet, s'il est **ailleurs** : celui de sa fenêtre.
pub fn elsewhere(app: &tauri::AppHandle, project_id: &str) -> Option<Desk> {
    // Les bancs ne peuvent pas déplacer la fenêtre du projet : ils disent où elle
    // serait. Jamais dans une version publiée.
    #[cfg(all(windows, debug_assertions))]
    if let Some(d) = std::env::var("BV_DESK").ok().and_then(|s| u128::from_str_radix(&s.replace('-', ""), 16).ok()) {
        return Some(Desk::from_u128(d));
    }
    let h = handle(&crate::windows::host(app, project_id)?)?;
    if here(h) {
        return None;
    }
    of(h)
}
