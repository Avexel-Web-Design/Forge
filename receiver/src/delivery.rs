use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Reply {
    pub id: String,
    pub folder: String,
    pub original: String,
    pub name: String,
    pub chunks: Vec<String>,
    pub secret: String,
}

pub fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn component(s: &str) -> String {
    let clean: String = s
        .chars()
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = clean.trim_end_matches([' ', '.']);
    let stem = clean.split('.').next().unwrap().trim().to_ascii_uppercase();
    let serial = ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix)
            .is_some_and(|suffix| suffix.chars().count() == 1 && "0123456789¹²³".contains(suffix))
    });
    if clean.is_empty()
        || serial
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
    {
        format!("_{clean}")
    } else {
        clean.to_owned()
    }
}

// Existing receivers did not mark their directories. Only move a directory
// whose entire contents match the receiver's generated filenames.
pub fn rename_folder(root: &Path, original: &str, destination: &str) -> io::Result<()> {
    if component(original) != original || component(destination) != destination {
        return Err(io::Error::other(
            "Folder name requires Windows character substitutions",
        ));
    }
    let from = root.join(original);
    let to = root.join(destination);
    let info = match fs::symlink_metadata(&from) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("Folder is a reparse point"));
        }
    }
    if !info.is_dir() || from.canonicalize()?.parent() != Some(root.canonicalize()?.as_path()) {
        return Err(io::Error::other("Not a local project directory"));
    }
    match fs::symlink_metadata(&to) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Ok(_)
            if original.eq_ignore_ascii_case(destination)
                && from.canonicalize()? == to.canonicalize()? => {}
        Ok(_) => return Err(io::Error::other("Destination already exists")),
        Err(e) => return Err(e),
    }
    let mut found = false;
    for entry in fs::read_dir(&from)? {
        let entry = entry?;
        let name = entry.file_name();
        let generated = name
            .to_str()
            .and_then(|n| n.strip_suffix(".nc"))
            .and_then(|n| n.rsplit_once('-'))
            .is_some_and(|(_, suffix)| {
                suffix.len() == 8 && suffix.bytes().all(|b| b.is_ascii_hexdigit())
            });
        if !entry.file_type()?.is_file() || !generated {
            return Err(io::Error::other("Folder contains other files"));
        }
        found = true;
    }
    if found {
        fs::rename(from, to)?;
    }
    Ok(())
}

pub fn save(root: &Path, job: &Reply) -> io::Result<PathBuf> {
    if !valid_id(&job.id) || !job.name.ends_with(".nc") {
        return Err(io::Error::other("Invalid delivery"));
    }
    let mut dir = root.to_owned();
    if !job.folder.is_empty() {
        dir.push(component(&job.folder));
    }
    fs::create_dir_all(&dir)?;
    if !fs::symlink_metadata(&dir)?.is_dir()
        || !dir.canonicalize()?.starts_with(root.canonicalize()?)
    {
        return Err(io::Error::other("Invalid project directory"));
    }
    let mut data = Vec::new();
    for chunk in &job.chunks {
        STANDARD
            .decode_vec(chunk, &mut data)
            .map_err(io::Error::other)?;
    }
    if data.is_empty() {
        return Err(io::Error::other("Empty program"));
    }
    let name = component(job.name.strip_suffix(".nc").unwrap());
    let path = dir.join(format!("{}-{}.nc", name, &job.id[..8]));
    // A lost acknowledgement may deliver the same job again.
    if let Ok(info) = fs::symlink_metadata(&path) {
        if info.is_file() && info.len() == data.len() as u64 && fs::read(&path)? == data {
            return Ok(path);
        }
        return Err(io::Error::other("Conflicting file in Incoming"));
    }
    let temp = dir.join(format!(".{}.part", job.id));
    if temp.try_exists()? {
        fs::remove_file(&temp)?;
    }
    let mut file = fs::File::create_new(&temp)?;
    file.write_all(&data)?;
    file.sync_all()?;
    drop(file);
    // Publish without ever replacing an open program.
    fs::hard_link(&temp, &path)?;
    let _ = fs::remove_file(&temp);
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safe_names() {
        for (raw, want) in [
            ("..", "_"),
            ("CON.txt", "_CON.txt"),
            ("LPT2", "_LPT2"),
            ("a/b:c.", "a_b_c"),
            ("Intake 2", "Intake 2"),
        ] {
            assert_eq!(component(raw), want);
        }
    }
    #[test]
    fn rename_guards() {
        let root = std::env::temp_dir().join(format!("bw-rename-{}", std::process::id()));
        let old = root.join("Arm");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("Plate-1234abcd.nc"), b"code").unwrap();
        assert!(rename_folder(&root, "Arm", "../escape").is_err());
        fs::write(old.join("notes.txt"), b"notes").unwrap();
        assert!(rename_folder(&root, "Arm", "Links").is_err());
        fs::remove_file(old.join("notes.txt")).unwrap();
        fs::create_dir(root.join("Links")).unwrap();
        assert!(rename_folder(&root, "Arm", "Links").is_err());
        fs::remove_dir(root.join("Links")).unwrap();
        rename_folder(&root, "Arm", "Links").unwrap();
        rename_folder(&root, "Arm", "Links").unwrap();
        assert_eq!(
            fs::read(root.join("Links/Plate-1234abcd.nc")).unwrap(),
            b"code"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delivery_and_retry() {
        let dir = std::env::temp_dir().join(format!("bw-test-{}", std::process::id()));
        let mut job = Reply {
            id: "abcd1234-1234-1234-1234-123456789abc".into(),
            folder: "Robot".into(),
            name: "Arm.nc".into(),
            chunks: vec![STANDARD.encode("one"), STANDARD.encode("two")],
            ..Default::default()
        };
        let path = save(&dir, &job).unwrap();
        assert_eq!(path, dir.join("Robot").join("Arm-abcd1234.nc"));
        assert_eq!(fs::read(&path).unwrap(), b"onetwo");
        assert_eq!(save(&dir, &job).unwrap(), path);
        fs::write(&path, b"existing").unwrap();
        assert!(save(&dir, &job).is_err());
        assert_eq!(fs::read(path).unwrap(), b"existing");
        job.folder.clear();
        assert_eq!(save(&dir, &job).unwrap().parent(), Some(dir.as_path()));
        fs::remove_dir_all(dir).unwrap();
    }
}
