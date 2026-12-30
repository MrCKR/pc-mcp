//! Migrate the immediately preceding updater (0.2.0–0.2.2). It staged the
//! new EXE, then copied itself to a randomly named helper in the same folder.
//! An old-looking name alone is never evidence. Without a matching installed
//! image, cached package and one unambiguous official helper, leave it alone.
use super::*;

// Fingerprints of the Windows x64 artifacts, not the source archives.
const PREVIOUS: [(&str, &str); 3] = [
    (
        "0.2.0",
        "bf96f12117f600a8f5f68e35924dd08a5f32ccf1061e30b751e1e025e2e72592",
    ),
    (
        "0.2.1",
        "9765582fca8224f10ecf7cff99cae695aa429fd6ef0b02d4836373b4d6b68c97",
    ),
    (
        "0.2.2",
        "a05f5f7818a1d275778d17f305b09be6b4669f2b8ffdec033366ed327f376d5a",
    ),
];

fn helper_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    let Some(id) = name
        .strip_prefix("PC-MCP-")
        .and_then(|n| n.strip_suffix(".bak.exe"))
    else {
        return false;
    };
    Uuid::parse_str(id).is_ok_and(|v| v.get_version_num() == 4 && v.to_string() == id)
}

pub(in crate::update) fn reconcile(dir: &Path) -> Result<()> {
    let target = image(&std::env::current_exe()?)?;
    let version = crate::VERSION;
    numbers(version)?; // Old helpers only ever installed stable releases.
    ensure!(!helper_name(&target));
    let updates = dir.join("updates");
    ensure!(updates.symlink_metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0);
    let cache = updates.join(format!("PC-MCP-{version}-x64.exe"));
    let (cached, cache_id) = locked(&cache, false)?;
    let (current, current_id) = locked(&target, false)?;
    ensure!(cache_id != current_id && current.metadata()?.len() == cached.metadata()?.len());
    product(&target, version)?;
    let hash = digest(&current)?;
    ensure!(digest(&cached)? == hash);
    let staged_at = current.metadata()?.creation_time();
    ensure!(cached.metadata()?.creation_time() <= staged_at);
    let folder = target.parent().context("Missing application folder")?;
    let _pinned = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(folder)?;
    let mut matched = None;
    for entry in std::fs::read_dir(folder)? {
        let path = entry?.path();
        if !helper_name(&path) {
            continue;
        }
        let (file, id) = locked(&path, false)?;
        let info = file.metadata()?;
        // Strictly bound to the staging time, not the last time the user ran
        // the app. A manual copy of an unrelated backup is not a transaction.
        if !(staged_at..=staged_at.saturating_add(30 * 10_000_000)).contains(&info.creation_time())
            || info.len() > MAX_SIZE
            || id == current_id
            || id == cache_id
        {
            continue;
        }
        let previous = digest(&file)?;
        if let Some((old, _)) = PREVIOUS.iter().find(|(_, known)| *known == previous) {
            product(&path, old)?;
            ensure!(newer(version, old)? && matched.is_none());
            let stem = path.with_extension("");
            ensure!(
                !stem.with_extension("old").try_exists()?
                    && !stem.with_extension("part").try_exists()?
            );
            matched = Some((path, id, previous));
        }
    }
    let (helper, id, prev) = matched.context("No confirmed legacy update")?;
    drop(cached);
    // Only the exact handle may be marked for deletion. Windows refuses an
    // active image; the updater can briefly outlive the new process startup.
    retire(&helper, id, &prev)?;
    retire(&cache, cache_id, &hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_legacy_names() {
        let id = Uuid::new_v4();
        let valid = format!("PC-MCP-{id}.bak.exe");
        assert!(helper_name(Path::new(&valid)));
        for name in [
            "PC-MCP-backup.bak.exe",
            "PC-MCP-00000000-0000-0000-0000-000000000000.bak.exe",
            "app.exe",
            &format!("{valid}.bak.exe"),
        ] {
            assert!(!helper_name(Path::new(name)));
        }
    }
    #[test]
    fn cleanup_never_deletes_a_replacement_or_wrong_digest() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir
            .path()
            .join(format!("PC-MCP-{}.bak.exe", Uuid::new_v4()));
        std::fs::write(&p, b"test")?;
        let (f, id) = locked(&p, false)?;
        let sha = digest(&f)?;
        drop(f);
        assert!(retire(&p, id, &"0".repeat(64)).is_err());
        std::fs::rename(&p, dir.path().join("original"))?;
        std::fs::write(&p, b"test")?;
        assert!(retire(&p, id, &sha).is_err());
        assert_eq!(std::fs::read(&p)?, b"test");
        Ok(())
    }
}
