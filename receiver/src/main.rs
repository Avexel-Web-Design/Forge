#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(any(windows, test))]
mod delivery;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
fn main() {
    if let Err(error) = windows::run() {
        windows::notify("startup", &error.to_string());
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Baywatch Receiver requires Windows.");
}
