//! The random token every URL starts with, kept in ~/Library/Caches/deskmate/token (readable by this
//! user only, as server.py made it): read if it looks like a token, else made anew.

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;

fn looks_right(t: &str) -> bool {
    t.len() >= 16 && t.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// `secrets.token_urlsafe(18)`: 18 random bytes as unpadded URL-safe base64 (24 characters).
fn token_urlsafe() -> std::io::Result<String> {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut raw = [0u8; 18];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut raw)?;
    let mut out = String::with_capacity(24);
    for c in raw.chunks(3) {
        let n = (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
        for k in (0..4).rev() {
            out.push(ABC[(n >> (6 * k) & 63) as usize] as char);
        }
    }
    Ok(out)
}

/// The token in `cache`/token, made (mode 0600) when missing or not a token.
pub fn read_token(cache: &str) -> std::io::Result<String> {
    std::fs::create_dir_all(cache)?;
    let path = format!("{}/token", cache);
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(s) = String::from_utf8(bytes) {
            let t = crate::util::strip(&s);
            if looks_right(t) {
                return Ok(t.to_string());
            }
        }
    }
    let t = token_urlsafe()?;
    let mut f = OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&path)?;
    f.write_all(t.as_bytes())?;
    Ok(t)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn keeps_a_good_token_and_replaces_a_bad_one() {
        let dir = crate::tests::scratch("token");
        let cache = format!("{}/Library/Caches/deskmate", dir);
        let made = read_token(&cache).unwrap();
        assert_eq!(made.len(), 24);
        assert!(looks_right(&made));
        let path = format!("{}/token", cache);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(read_token(&cache).unwrap(), made, "read back, not made again");
        std::fs::write(&path, "  abcdefghijklmnopqrstuvwxyz_-0123\n").unwrap();
        assert_eq!(read_token(&cache).unwrap(), "abcdefghijklmnopqrstuvwxyz_-0123");
        std::fs::write(&path, "short").unwrap();
        let again = read_token(&cache).unwrap();
        assert_ne!(again, "short");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), again);
    }
}
