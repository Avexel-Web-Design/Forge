use crate::delivery::{Reply, save, valid_id};
use rune_notify::{Identity, Notification};
use rune_shell::{
    clipboard,
    credentials::Credentials,
    login_item::{self, LoginItemOptions},
    open_path::open_path,
    tray::{Tray, TrayEvent, TrayIcon, TrayItem, TraySpec},
};
use std::{fs, sync::mpsc, time::Duration};
use ureq::{
    Agent,
    tls::{RootCerts, TlsConfig, TlsProvider},
};

const APP: &str = "com.frc7790.BaywatchReceiver";
const TITLE: &str = "Baywatch Receiver";
const ENDPOINT: &str = "https://cam.frc7790.com/api/cnc/device";
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn notify(id: &str, text: &str) {
    rune_notify::post(&Notification::new(id, TITLE).body(text));
}

fn menu(status: &str, startup: bool) -> Vec<TrayItem> {
    vec![
        TrayItem::action("status", status).enabled(false),
        TrayItem::action("open", "Open incoming folder"),
        TrayItem::action("pair", "Pair from clipboard"),
        TrayItem::check("login", "Start at sign-in", startup),
        TrayItem::Separator,
        TrayItem::action("exit", "Exit"),
    ]
}

fn icon() -> TrayIcon {
    let mut pixels = Vec::new();
    for y in -16i32..16 {
        for x in -16i32..16 {
            let r = x * x + y * y;
            pixels.extend_from_slice(if r > 225 {
                &[0, 0, 0, 0]
            } else if r < 12 || (80..125).contains(&r) || x == 0 || y == 0 {
                &[255, 255, 255, 255]
            } else {
                &[0, 111, 150, 255]
            });
        }
    }
    TrayIcon::rgba(32, 32, pixels)
}

fn exchange(agent: &Agent, key: &str, ack: &str) -> Result<Reply> {
    let mut req = agent
        .post(ENDPOINT)
        .header("X-Folder-Moves", "1")
        .header("Authorization", format!("Bearer {key}"));
    if !ack.is_empty() {
        req = req.header("X-Delivered", ack);
    }
    let mut response = req.send_empty()?;
    if response.status() != 200 {
        return Err("Unexpected receiver response".into());
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(7 << 20)
        .read_to_vec()?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn pair(agent: &Agent, credentials: &Credentials) -> Result<String> {
    let bytes =
        clipboard::clipboard_read_format("text/plain").ok_or("Copy a pairing code first")?;
    let code = std::str::from_utf8(&bytes)?.trim();
    if !valid_id(code) {
        return Err("Copy a new pairing code first".into());
    }
    let secret = exchange(agent, code, "")?.secret;
    if secret.len() != 72 {
        return Err("Pairing failed".into());
    }
    credentials.write(APP, "AltMill", secret.as_bytes())?;
    Ok(secret)
}

pub fn run() -> Result<()> {
    rune_notify::register(&Identity::new(APP, TITLE))?;
    let local = dirs::data_local_dir()
        .ok_or("Missing LocalAppData")?
        .join("Baywatch CAM");
    fs::create_dir_all(&local)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(local.join("receiver.lock"))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => return Ok(()),
        Err(fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    let dir = dirs::document_dir()
        .ok_or("Missing Documents folder")?
        .join("Baywatch CAM")
        .join("Incoming");
    fs::create_dir_all(&dir)?;
    let login = LoginItemOptions::new().app_id(APP).display_name(TITLE);
    if !local.join("initialized").exists() {
        if login_item::enable_with(&login).is_ok() {
            fs::write(local.join("initialized"), b"1")?;
        } else {
            notify(
                "startup",
                "Could not enable Start at sign-in. Retry from the tray menu.",
            );
        }
    }
    let credentials = Credentials::system();
    let mut key = credentials
        .read(APP)?
        .map(|c| String::from_utf8_lossy(c.secret()).into_owned())
        .unwrap_or_default();
    let agent = Agent::config_builder()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(20)))
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .new_agent();
    let (tx, rx) = mpsc::channel();
    let spec = TraySpec::new(APP, TITLE, icon())
        .tooltip(TITLE)
        .menu_on_primary_click(true)
        .menu(menu(
            "Starting…",
            login_item::status_with(&login).is_enabled(),
        ));
    let tray = Tray::new(spec, move |event| {
        if let TrayEvent::Menu(id) = event {
            let _ = tx.send(id);
        }
    })?;
    if key.is_empty() {
        notify(
            "pair",
            "Copy the code from Baywatch CAM and choose Pair from clipboard in the tray menu.",
        )
    }
    let mut ack = String::new();
    let mut previous = String::new();
    let mut delay = Duration::ZERO;
    loop {
        let action = match rx.recv_timeout(delay) {
            Ok(a) => a,
            Err(mpsc::RecvTimeoutError::Timeout) => String::new(),
            Err(_) => break,
        };
        match action.as_str() {
            "exit" => break,
            "open" => {
                if open_path(&dir).is_err() {
                    notify("open", "Could not open Incoming.")
                }
            }
            "login" => {
                let result = if login_item::status_with(&login).is_enabled() {
                    login_item::disable_with(&login)
                } else {
                    login_item::enable_with(&login)
                };
                if result.is_err() {
                    notify("login", "Could not change login setting.")
                }
                previous.clear();
            }
            "pair" => match pair(&agent, &credentials) {
                Ok(secret) => {
                    key = secret;
                    ack.clear();
                    notify("pair", "Paired with Baywatch CAM.")
                }
                Err(e) => notify("pair", &format!("Pairing failed: {e}")),
            },
            _ => {}
        }
        delay = Duration::from_secs(10);
        let status = if key.is_empty() {
            "Not paired".to_owned()
        } else {
            match exchange(&agent, &key, &ack) {
                Err(e)
                    if matches!(
                        e.downcast_ref::<ureq::Error>(),
                        Some(ureq::Error::StatusCode(403))
                    ) =>
                {
                    key.clear();
                    let _ = credentials.delete(APP);
                    "Access revoked. Pair again.".to_owned()
                }
                Err(_) => "Offline · retrying".to_owned(),
                Ok(job) => {
                    ack.clear();
                    if !job.original.is_empty() && valid_id(&job.id) {
                        if let Err(error) =
                            crate::delivery::rename_folder(&dir, &job.original, &job.folder)
                        {
                            notify(
                                &job.id,
                                &format!(
                                    "Skipped rename of {} to {}: {error}",
                                    job.original, job.folder
                                ),
                            );
                        }
                        // A local conflict must not block new programs.
                        ack = job.id;
                        delay = Duration::ZERO;
                        "Connected · AltMill".to_owned()
                    } else if job.id.is_empty() {
                        "Connected · AltMill".to_owned()
                    } else {
                        match save(&dir, &job) {
                            Ok(path) => {
                                notify(
                                    &job.id,
                                    &format!(
                                        "Received {}",
                                        path.strip_prefix(&dir).unwrap_or(&path).display()
                                    ),
                                );
                                ack = job.id;
                                delay = Duration::ZERO;
                                "Connected · AltMill".to_owned()
                            }
                            Err(e) => format!("Save failed: {e}"),
                        }
                    }
                }
            }
        };
        if status != previous {
            if status.starts_with("Save failed") {
                notify("error", &status)
            }
            tray.set_tooltip(format!("{TITLE} · {status}"));
            tray.set_menu(menu(&status, login_item::status_with(&login).is_enabled()));
            previous = status;
        }
    }
    Ok(())
}
