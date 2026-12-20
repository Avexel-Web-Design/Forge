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
