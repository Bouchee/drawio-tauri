use std::{
    borrow::Cow,
    sync::{Arc, Mutex},
    thread::{Builder, JoinHandle},
};
use tauri::{
    utils::assets::{AssetKey, AssetsIter, CspHash},
    Assets, Wry,
};

const EDITOR: &str = "/js/app.min.js";

pub(crate) struct EditorAssets {
    source: Arc<dyn Assets<Wry>>,
    pending: Mutex<Option<JoinHandle<Option<Vec<u8>>>>>,
}

impl EditorAssets {
    pub(crate) fn new(assets: Box<dyn Assets<Wry>>) -> Self {
        let source: Arc<dyn Assets<Wry>> = assets.into();
        let worker = source.clone();
        let pending = Builder::new()
            .spawn(move || worker.get(&EDITOR.into()).map(Cow::into_owned))
            .ok();
        Self {
            source,
            pending: Mutex::new(pending),
        }
    }
}

impl Assets<Wry> for EditorAssets {
    fn setup(&self, app: &tauri::App<Wry>) {
        self.source.setup(app);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if key.as_ref() == EDITOR {
            // Transfer the decompressed bytes once, without retaining a second copy for later windows.
            let pending = self.pending.lock().unwrap().take();
            if let Some(bytes) = pending.and_then(|task| task.join().ok().flatten()) {
                return Some(Cow::Owned(bytes));
            }
        }
        self.source.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.source.iter()
    }

    fn csp_hashes(&self, key: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.source.csp_hashes(key)
    }
}

#[test]
fn concurrent_editor_requests_consume_the_preload_once() {
    let context: tauri::Context<Wry> = tauri::generate_context!();
    let assets = EditorAssets::new(context.assets);
    assert!(assets.get(&"/index.html".into()).is_some());
    assert!(assets.pending.lock().unwrap().is_some());
    std::thread::scope(|scope| {
        let another = scope.spawn(|| assets.get(&EDITOR.into()).unwrap());
        let first = assets.get(&EDITOR.into()).unwrap();
        assert_eq!(first, another.join().unwrap());
        assert!(assets.pending.lock().unwrap().is_none());
        assert_eq!(first, assets.get(&EDITOR.into()).unwrap());
    });
}
