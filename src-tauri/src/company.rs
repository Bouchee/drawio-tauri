use serde_json::{json, Value};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::{io::Read, path::Path};

// Match draw.io's parseJson for Windows editors that prefix UTF-8 with a BOM.
fn parse(bytes: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
}

fn read(path: &Path) -> Option<Value> {
    const MAX: u64 = 10 * 1024 * 1024;
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    #[cfg(windows)]
    options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options.read(true).open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX {
        return None;
    }
    parse(&bytes).ok()
}

const DESKTOP: [(&str, &str); 3] = [
    ("enableStoreBkp", "desktop.backup"),
    ("enableSpellCheck", "desktop.spellCheck"),
    ("isGoogleFontsEnabled", "desktop.googleFonts"),
];

#[derive(Default)]
pub struct Policy {
    pub desktop: Value,
    pub editor: Value,
    files: Vec<std::path::PathBuf>,
}

impl Policy {
    pub fn protects(&self, path: &Path) -> bool {
        !self.files.is_empty() && path.canonicalize().is_ok_and(|p| self.files.contains(&p))
    }
}

struct Sources {
    decided: std::collections::HashSet<&'static str>,
    policy: Policy,
    known: std::collections::HashSet<&'static str>,
}

impl Sources {
    fn new() -> Self {
        Self {
            decided: Default::default(),
            policy: Policy {
                desktop: json!({}),
                editor: json!({"defaults":{},"enforced":{},"incomplete":false,"decided":[]}),
                files: vec![],
            },
            known: include_str!("../gen/editor-keys.txt")
                .split_whitespace()
                .collect(),
        }
    }

    fn failed(&mut self) {
        eprintln!("Could not load a draw.io configuration source");
        self.decided.clear();
        self.policy.editor["incomplete"] = json!(true);
        self.policy.editor["decided"] = json!([]);
    }

    fn cache(&mut self, path: &Path) -> std::io::Result<()> {
        if self.policy.editor["incomplete"] == true {
            if let Some(saved) = read(path) {
                for (_, key) in DESKTOP {
                    if !self.decided.contains(key)
                        && saved[key]["value"].is_boolean()
                        && saved[key]["locked"].is_boolean()
                    {
                        self.policy.desktop[key] = saved[key].clone();
                    }
                }
            }
        } else if path.exists() || self.policy.desktop != json!({}) {
            crate::save_json(path, &self.policy.desktop, false)?;
        }
        Ok(())
    }

    fn layer(&mut self, value: Value) {
        let flat = value.get("defaults").is_none() && value.get("enforced").is_none();
        for (mode, other) in [("defaults", "enforced"), ("enforced", "defaults")] {
            let values = if flat && mode == "defaults" {
                &value
            } else {
                &value[mode]
            };
            let Some(items) = values.as_object() else {
                continue;
            };
            for (key, v) in items {
                if let Some((_, name)) = DESKTOP.iter().find(|(k, _)| *k == key) {
                    if v.is_boolean() {
                        self.decided.insert(*name);
                        self.policy.desktop[*name] = json!({"value":v,"locked":mode=="enforced"});
                    }
                } else if !v.is_null() && self.known.contains(key.as_str()) {
                    let editor = &mut self.policy.editor;
                    editor[other].as_object_mut().unwrap().remove(key);
                    editor[mode][key] = v.clone();
                    editor["decided"].as_array_mut().unwrap().push(json!(key));
                }
            }
        }
    }

    fn file(&mut self, path: &Path) {
        if let Some(real) = path.canonicalize().ok().filter(|_| path.is_absolute()) {
            self.policy.files.push(real);
        }
        match read(path) {
            Some(value) => self.layer(value),
            None => self.failed(),
        }
    }

    fn policy(&mut self, values: &Value) {
        if let Some(path) = values["ConfigFile"].as_str().filter(|p| !p.is_empty()) {
            self.file(Path::new(path));
        }
        match &values["Config"] {
            Value::String(s) if !s.trim().is_empty() => match parse(s.as_bytes()) {
                Ok(v) => self.layer(v),
                Err(_) => self.failed(),
            },
            v @ Value::Object(_) => self.layer(v.clone()),
            _ => {}
        }
    }

    #[cfg(windows)]
    fn system(&mut self) {
        use windows_sys::Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS},
            System::Registry::*,
        };
        let key: Vec<u16> = "SOFTWARE\\Policies\\JGraph\\draw.io\0"
            .encode_utf16()
            .collect();
        for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            let mut values = json!({});
            for field in ["ConfigFile", "Config"] {
                let name: Vec<u16> = field.encode_utf16().chain([0]).collect();
                let mut size = 0;
                // RegGetValue expands REG_EXPAND_SZ without running a shell.
                let read = |buf: *mut std::ffi::c_void, n: &mut u32| unsafe {
                    RegGetValueW(
                        root,
                        key.as_ptr(),
                        name.as_ptr(),
                        RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                        std::ptr::null_mut(),
                        buf,
                        n,
                    )
                };
                match read(std::ptr::null_mut(), &mut size) {
                    ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => continue,
                    ERROR_SUCCESS if size <= 20 * 1024 * 1024 => {}
                    _ => {
                        self.failed();
                        continue;
                    }
                }
                let mut buf = vec![0u16; size as usize / 2 + 1];
                if read(buf.as_mut_ptr().cast(), &mut size) != ERROR_SUCCESS {
                    self.failed();
                    continue;
                }
                let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                match String::from_utf16(&buf[..len]) {
                    Ok(s) => values[field] = Value::String(s),
                    Err(_) => self.failed(),
                }
            }
            self.policy(&values);
        }
    }

    #[cfg(target_os = "macos")]
    fn managed(&mut self, path: &Path, plist: bool) {
        use std::os::unix::fs::MetadataExt;
        let real = match path.canonicalize() {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => return self.failed(),
        };
        if !real.is_file()
            || !real.ancestors().all(|p| {
                p.metadata().is_ok_and(|m| {
                    let sticky = m.is_dir() && m.mode() & 0o1000 != 0;
                    m.uid() == 0
                        && (sticky
                            || (m.mode() & 2 == 0 && (m.mode() & 0o020 == 0 || m.gid() == 0)))
                })
            })
        {
            return self.failed();
        }
        if !plist {
            return self.file(&real);
        }
        match std::process::Command::new("/usr/bin/plutil")
            .args(["-convert", "json", "-o", "-"])
            .arg(real)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| serde_json::from_slice::<Value>(&o.stdout).ok())
            .filter(Value::is_object)
        {
            Some(v) => self.policy(&v),
            None => self.failed(),
        }
    }

    #[cfg(target_os = "macos")]
    fn system(&mut self) {
        self.managed(
            Path::new("/Library/Application Support/draw.io/company-config.json"),
            false,
        );
        let base = Path::new("/Library/Managed Preferences");
        let name = "com.jgraph.drawio.desktop.plist";
        if let Some(user) = std::process::Command::new("/usr/bin/id")
            .arg("-un")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok())
        {
            let user = user.trim();
            if !user.is_empty() && !user.contains('/') && user != "." && user != ".." {
                self.managed(&base.join(user).join(name), true);
            }
        }
        self.managed(&base.join(name), true);
    }
}

pub fn load(cache: &Path) -> Policy {
    let mut sources = Sources::new();
    sources.policy(&json!({"ConfigFile":std::env::var("DRAWIO_CONFIG_FILE").ok(),"Config":std::env::var("DRAWIO_CONFIG").ok()}));
    sources.system();
    if let Err(err) = sources.cache(cache) {
        eprintln!("Policy cache: {err}");
    }
    sources.policy
}

#[test]
fn transient_failure_keeps_policy_until_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache.json");
    let mut s = Sources::new();
    s.layer(json!({"enforced":{"enableStoreBkp":true,"enableSpellCheck":true}}));
    s.cache(&path).unwrap();
    let mut failure = Sources::new();
    failure.failed();
    failure.layer(json!({"enableSpellCheck":false}));
    failure.cache(&path).unwrap();
    assert_eq!(failure.policy.desktop["desktop.backup"]["locked"], true);
    assert_eq!(failure.policy.desktop["desktop.spellCheck"]["value"], false);
    Sources::new().cache(&path).unwrap();
    assert_eq!(read(&path).unwrap(), json!({}));
}

#[test]
fn policy_precedence_and_filtering() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    std::fs::write(
        &path,
        r#"{"enforced":{"enableStoreBkp":true,"defaultGridSize":14}}"#,
    )
    .unwrap();
    assert!(read(dir.path()).is_none());
    assert!(read(Path::new("Cargo.toml")).is_none());
    let mut s = Sources::new();
    s.policy(&json!({"ConfigFile":path,"Config":{"enableStoreBkp":false,"defaultGridSize":19,"plugins":["x"],"unknown":1,"enableSpellCheck":"yes"}}));
    assert!(s.policy.protects(&path));
    assert_eq!(
        s.policy.desktop,
        json!({"desktop.backup":{"value":false,"locked":false}})
    );
    assert_eq!(s.policy.editor["defaults"], json!({"defaultGridSize":19}));
    assert_eq!(s.policy.editor["enforced"], json!({}));
    s.file(&dir.path().join("missing"));
    s.policy(&json!({"Config":r#"{"enforced":{"defaultGridSize":24}}"#}));
    assert_eq!(s.policy.editor["decided"], json!(["defaultGridSize"]));
    assert_eq!(s.policy.editor["enforced"]["defaultGridSize"], 24);
}

#[test]
fn utf8_bom_in_files_and_inline_policy_preserves_precedence() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("policy.json");
    std::fs::write(
        &path,
        "\u{feff}{\"enforced\":{\"enableStoreBkp\":true,\"defaultGridSize\":17}}",
    )
    .unwrap();
    let mut s = Sources::new();
    s.policy(
        &json!({"ConfigFile":path,"Config":"\u{feff}{\"defaults\":{\"defaultGridSize\":21}}"}),
    );
    assert_eq!(
        s.policy.desktop["desktop.backup"],
        json!({"value":true,"locked":true})
    );
    assert_eq!(s.policy.editor["defaults"]["defaultGridSize"], 21);
    assert_eq!(s.policy.editor["enforced"], json!({}));
    assert_eq!(s.policy.editor["incomplete"], false);
    s.policy(&json!({"Config":"\u{feff}{"}));
    assert_eq!(s.policy.editor["incomplete"], true);
}
