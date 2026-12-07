use sha2::{Digest, Sha256};
use std::{fs, io, path::Path};

const SKILL: &str = include_str!("../../skills/owlr-ai/SKILL.md");
const LEGACY: &str = "owlr-workspace";

fn matches_skill(path: &Path) -> io::Result<bool> {
    Ok(fs::read_to_string(path)?.replace("\r\n", "\n") == SKILL.replace("\r\n", "\n"))
}

pub(super) fn inspect(root: &Path) -> io::Result<(&'static str, bool)> {
    let path = root.join("owlr-ai/SKILL.md");
    match matches_skill(&path) {
        Ok(true) => Ok(("Installed", true)),
        Ok(false) => Ok(("Locally modified", false)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok((
            if root.join(LEGACY).try_exists()? {
                "Legacy name; run owlr init"
            } else {
                "Not installed"
            },
            false,
        )),
        Err(e) => Err(e),
    }
}

pub(super) fn install(root: &Path) -> io::Result<(&'static str, bool)> {
    fs::create_dir_all(root)?;
    let dest = root.join("owlr-ai");
    let path = dest.join("SKILL.md");
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".owlr-skill.lock"))?;
    lock.lock()?;
    let installed = !dest.try_exists()?;
    if installed {
        let staged = tempfile::Builder::new()
            .prefix(".owlr-setup-")
            .tempdir_in(root)?;
        fs::write(staged.path().join("SKILL.md"), SKILL)?;
        fs::rename(staged.path(), &dest)?;
    } else if !matches_skill(&path)? {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("Existing skill differs; review {}", path.display()),
        ));
    }
    let old = root.join(LEGACY);
    if !old.try_exists()? {
        return Ok((
            if installed {
                "Installed"
            } else {
                "Already installed"
            },
            true,
        ));
    }
    // Only retire an unmodified, single-file release. Never traverse linked
    // directories or remove extra files that belong to the user.
    let old_file = old.join("SKILL.md");
    if fs::symlink_metadata(&old)?.file_type().is_dir()
        && fs::read_dir(&old)?.count() == 1
        && fs::symlink_metadata(&old_file).is_ok_and(|m| m.file_type().is_file())
    {
        let bytes = fs::read(&old_file)?;
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let known = matches!(
            hash.as_str(),
            "015928f26574ede046085ed1e7cf07dd5e354a84346267114a70e4328852ae03"
                | "44423e207657b8176a180ef2fd6d275143df3e59243064170b839d0524da1a36"
        );
        if known
            || std::str::from_utf8(&bytes).is_ok_and(|text| {
                text.replace("\r\n", "\n")
                    == SKILL.replace("\r\n", "\n").replacen(
                        "name: owlr-ai",
                        "name: owlr-workspace",
                        1,
                    )
            })
        {
            fs::remove_file(old_file)?;
            fs::remove_dir(old)?;
            return Ok(("Installed", true));
        }
    }
    Ok(("Installed; custom owlr-workspace preserved", false))
}
