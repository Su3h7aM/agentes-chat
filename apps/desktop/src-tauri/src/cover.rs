//! The main window's cover: a page of the app itself (`cover.html`, local) over the server's page, so the
//! window is never blank. It shows when the app opens, whenever the page loads whole again (⌘R,
//! macOS ending the page, switching servers) and while the server can't be reached; it goes when the
//! page says it painted (`page_ready`). The cover only asks the server open now whether it answers, to tell
//! offline from down, and may only ask to load the page again or to step aside (capabilities/cover.json).
//!
//! Not as a child web view on Linux: Tauri packs one into the window's vertical box, so the cover and the site
//! split the window instead of the cover lying over the page. There the window starts on `cover.html` in its only
//! web view and navigates to the site once the server answers; the page's own boot splash then takes over. The
//! cover page goes with that navigation, so its never-painted checks are kept here (`to_site`): the site loads
//! again, and then the window goes back to the cover, which says the page didn't open.
//!
//! A page that never paints while its server answers (seen on macOS: the web view's own HTTP cache left it stuck,
//! and only clearing it brought the site back) is never left as a blank window: the cover loads it again, then
//! again with that cache cleared (cookies and the site's storage stay: no one is signed out, nothing typed is
//! lost), and then says it didn't open. An opening that never painted clears that cache on the next one, and
//! each step is written to the window's log (`window.log` in the app's log folder).

use std::sync::Mutex;
use std::time::Duration;

use std::path::PathBuf;

use tauri::window::Color;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewBuilder, WebviewUrl};

use crate::main_window;

pub const LABEL: &str = "main-cover";

/// Linux: how long the site may take to paint after leaving the cover page, before it loads again, and again before
/// the cover comes back (the cover's own first two steps are 12 s apart, stuck.ts).
const STUCK_AFTER: Duration = Duration::from_secs(12);
/// The cover fades out (cover.css) before it is hidden.
const FADE: Duration = Duration::from_millis(260);
/// The sky's deepest tone (packages/ui sky SKY_TONES[0]), before the cover's page paints.
const SKY: Color = Color(10, 63, 156, 255);
/// Written when the window opens, removed when the site paints: still there at the next opening, the last one
/// never painted. It holds how that opening drew (graphics.rs `marker`), and whether its page arrived.
pub const PENDING_FILE: &str = "page-pending";
/// The marker is removed (`page_ready`) and moved on (`site_loaded`) from different threads.
static MARKER: Mutex<()> = Mutex::new(());

#[derive(Default)]
pub struct Cover(Mutex<Shown>);

#[derive(Default)]
struct Shown {
    /// It covers the site now.
    covering: bool,
    /// Each showing gets a new one: a late hide meant for an earlier showing does nothing.
    generation: u64,
    /// The cover's page asked to stay (`cover_hold`): the site's paint doesn't lift it, Show it anyway does.
    held: bool,
    linux: LinuxCover,
    /// Linux: each trip from the cover page to the site gets a new one, so only the last one's watch acts.
    watch: u64,
    /// Whether the site has painted since this window opened, cover or no cover.
    load: Load,
}

#[derive(Default)]
struct LinuxCover {
    page: Option<Url>,
    destination: Option<Url>,
    checked_server: Option<String>,
    navigating: bool,
}

impl Shown {
    fn linux_can_navigate(&self, site: &Url) -> bool {
        !self.held
            && self.linux.checked_server.as_deref()
                == Some(site.origin().ascii_serialization().as_str())
    }
}

/// Whether the site has painted, independently of which web view shows the cover.
#[derive(Default)]
struct Load {
    painted: bool,
}

impl Load {
    fn opening(&mut self) {
        self.painted = false;
    }

    fn painted(&mut self) {
        self.painted = true;
    }

    fn needs_reload(&self) -> bool {
        !self.painted
    }
}

/// Linux starts the main window on the cover page instead of adding a child web view (Tauri puts a child web view
/// in the window's vertical box there, where it shares the height with the site instead of covering it).
pub fn opens_in_page() -> bool {
    cfg!(target_os = "linux")
}

fn separate_cover() -> bool {
    !opens_in_page()
}

/// Whether `url` is the app's cover page (Linux opens the main window on it).
pub fn on_cover_page(url: &Url) -> bool {
    url.path() == "/cover.html"
}

pub fn is_app_cover(app: &AppHandle, url: &Url) -> bool {
    if !opens_in_page() || !on_cover_page(url) {
        return false;
    }
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) || (tauri::is_dev()
        && app
            .config()
            .build
            .dev_url
            .as_ref()
            .is_some_and(|dev| url.origin() == dev.origin()))
}

/// Linux's cover: the main window's only web view while it shows the cover page. Every command the cover may call
/// takes it beside the separate cover's label.
pub fn main_on_cover(webview: &tauri::Webview) -> bool {
    webview.label() == main_window::LABEL
        && webview
            .url()
            .is_ok_and(|url| is_app_cover(webview.app_handle(), &url))
}

/// Adds the cover to the freshly made main window: showing (the splash) when the window opens a server, hidden and with
/// no size when it opens with no server chosen yet (the app layer's first run covers the window then, ADR 0265).
/// Nothing on Linux: the main window itself starts on the cover page.
pub fn attach(app: &AppHandle, window: &tauri::Window, splash: bool) -> tauri::Result<()> {
    if !separate_cover() {
        return Ok(());
    }
    // Covering from before the cover's web view exists: making it can take seconds (WebView2's first start), and a
    // site that paints meanwhile must still find a cover to step aside from.
    {
        let mut shown = lock(app);
        shown.covering = splash;
        shown.generation += 1;
    }
    let size = if splash {
        main_window::window_points(window)?
    } else {
        LogicalSize::new(0.0, 0.0)
    };
    let on_load = app.clone();
    let cover = WebviewBuilder::new(LABEL, WebviewUrl::App("cover.html".into()))
        // Transparent only where the site shows through it as it fades: a transparent WebView2 shows black, not
        // the web view under it, and drops the color.
        .transparent(!cfg!(target_os = "windows"))
        .background_color(SKY)
        .auto_resize()
        // Its page draws the window's buttons on Windows: it hears how the window is (title_bar.rs).
        .on_page_load(move |_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                crate::title_bar::page_loaded(&on_load, LABEL);
            }
        });
    window.add_child(cover, LogicalPosition::new(0.0, 0.0), size)?;
    // A splash covers from here on, with its buttons when the server won't start: the site under it lets go of the
    // pointer now, not at the next change of what is on top.
    main_window::pointer_to_top(app);
    // The site painted while the cover was being made (or there is no site yet): it steps aside at once.
    if !lock(app).covering {
        if let Some(cover) = app.get_webview(LABEL) {
            let _ = cover.hide();
            let _ = cover.set_size(LogicalSize::new(0.0, 0.0));
            if splash {
                crate::bench::cover_gone();
            }
            main_window::keep_lights(app);
            main_window::focus_top(app, true);
        }
    }
    Ok(())
}

fn lock(app: &AppHandle) -> std::sync::MutexGuard<'_, Shown> {
    app.state::<Cover>()
        .inner()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// The cover is over the site now (the site isn't there for the app layer, `app_layer.rs`).
pub fn covering(app: &AppHandle) -> bool {
    lock(app).covering
}

/// Covers the site now (it is loading a whole page again).
pub fn show(app: &AppHandle) {
    // A whole page is loading again: the site has not painted this one yet, cover or no cover.
    lock(app).load.opening();
    if !separate_cover() {
        // Linux's main page is the cover or the site; the app layer still needs to hear which one is there.
        crate::app_layer::site_changed(app);
        return;
    }
    cover(app, false);
}

/// `held`: in the same step, so a paint that comes meanwhile can't lift it.
fn cover(app: &AppHandle, held: bool) {
    let was_shown = {
        let mut shown = lock(app);
        let was_shown = shown.covering;
        shown.generation += 1;
        shown.covering = true;
        // A new page: the cover's page checks it again and holds again if it must.
        shown.held = held;
        was_shown
    };
    let Some(cover) = app.get_webview(LABEL) else {
        return;
    };
    if !was_shown {
        let _ = cover.eval("window.__coverShown?.()");
    }
    // Whatever became of its size while it was hidden, it shows as large as the window.
    if let Some(Ok(size)) = app
        .get_window(main_window::LABEL)
        .map(|w| main_window::window_points(&w))
    {
        let _ = cover.set_size(size);
    }
    let _ = cover.show();
    crate::title_bar::tell(app);
    main_window::keep_lights(app);
    // Typing goes to what shows, not to the page loading behind it (the app layer first, when it is over both).
    main_window::focus_top(app, true);
    crate::app_layer::site_changed(app);
}

/// The site painted: the cover fades and steps aside.
pub fn hide(app: &AppHandle) {
    let generation = {
        let shown = lock(app);
        if !shown.covering || shown.held {
            return;
        }
        shown.generation
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let current = |app: &AppHandle| lock(app).generation == generation;
        let cover = app.get_webview(LABEL);
        if !current(&app) {
            return;
        }
        // On Windows the cover WebView2 is opaque (transparent(false)), so fading the wordmark onto a solid blue
        // backdrop before snapping away only adds 260 ms of dead cold-start latency.
        if !cfg!(target_os = "windows") {
            if let Some(cover) = &cover {
                let _ = cover.eval("window.__coverFade?.()");
                std::thread::sleep(FADE);
            }
        }
        {
            let mut shown = lock(&app);
            if shown.generation != generation {
                return; // shown again meanwhile
            }
            shown.covering = false;
            crate::bench::cover_gone();
            let Some(cover) = &cover else { return };
            // Under the lock, so a `show` that comes now is queued after these and is never undone by them (both
            // only queue their changes on the event loop).
            let _ = cover.hide();
            // Hidden, it still sits over the site, and macOS hands a drag to the view on top, hidden or not: files
            // dragged into a conversation (from Finder, a screenshot's thumbnail) went to the cover and were lost.
            // With no size it is under nothing; `show` gives it the window's size again.
            let _ = cover.set_size(LogicalSize::new(0.0, 0.0));
        }
        // Hiding a web view lays the window out anew, the buttons back at the title bar's top.
        main_window::keep_lights(&app);
        main_window::focus_top(&app, true);
        crate::app_layer::site_changed(&app);
    });
}

/// The server here answers now at the address the window opens (local_server.rs: it came up, or Tailscale
/// shares it again). The window opens with the app, before that server is up: its first load was refused and
/// left nothing to reload, and the cover's own checks then find the server up and wait for a page that never
/// comes, so while the site hasn't painted, the window asks for it again.
pub fn server_here_ready(app: &AppHandle) {
    {
        let shown = lock(app);
        if shown.held || !shown.load.needs_reload() {
            return;
        }
    }
    let Some(site) = main_window::site(app) else {
        return;
    };
    let origin = site.origin().ascii_serialization();
    if !crate::local_server::is_here(app, &origin)
        || !crate::local_server::answers_within(app, &origin, Duration::ZERO)
    {
        return;
    }
    if let Some(page) = app.get_webview(main_window::LABEL) {
        if opens_in_page() {
            if !main_on_cover(&page) {
                let _ = to_site(app, &page);
            }
        } else {
            let _ = page.navigate(site);
        }
    }
}

/// The server here can't start while a page of it is on screen: the cover comes back over it (Try again, Copy
/// details), and loads the page again once it answers.
pub fn over_server_here(app: &AppHandle) {
    let Some(site) = main_window::site(app) else {
        return;
    };
    if crate::local_server::is_here(app, &site.origin().ascii_serialization()) {
        show(app);
    }
}

/// The site, once it painted its first screen (apps/web `pageReady`), or a page in its place (the proxy's "back in a
/// moment" while the server restarts, the boot's fallback when the site's files didn't load): each lifts the cover,
/// and only the site's own (`site`) ends the app's opening. `frame`: the page draws the window's buttons (a site that
/// knows `windowButtons`, Windows); a page that doesn't brings the system's title bar back (title_bar.rs).
#[tauri::command]
pub fn page_ready(
    app: AppHandle,
    webview: tauri::Webview,
    site: Option<bool>,
    frame: Option<bool>,
) -> Result<(), String> {
    if webview.label() != main_window::LABEL {
        return Err("only the site says it painted".into());
    }
    lock(&app).load.painted();
    if let Some(path) = pending_path(&app) {
        tauri::async_runtime::spawn_blocking(move || {
            if path.exists() {
                let _marker = MARKER.lock();
                let _ = std::fs::remove_file(path);
            }
        });
    }
    if site == Some(true) {
        crate::vitals::painted();
        crate::bench::painted(&app, &webview);
    }
    crate::title_bar::page_painted(&app, frame == Some(true));
    hide(&app);
    // A layer that waited for the site steps aside now (a server just chosen in the first run, ADR 0265).
    crate::app_layer::site_painted(&app);
    Ok(())
}

/// The site's page finished loading (on Linux, on the graphics card, before it painted): when WebKit's own answer for
/// it is the page, the opening's marker says it arrived, so a window that then stays black falls back at the next
/// opening (graphics.rs `decide`). A load that failed (offline, the server down, a proxy's error page) leaves it as it
/// was.
pub fn site_loaded(app: &AppHandle, page: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        /// The way the opening draws, while its page hasn't arrived yet.
        fn loading(path: &std::path::Path) -> Option<String> {
            let marker = std::fs::read_to_string(path).ok()?;
            marker
                .strip_suffix(crate::graphics::LOADING)
                .map(str::to_owned)
        }
        // Linux opens on the app's own cover page, which answers 200 from the app itself: only the site arriving counts.
        if page.url().is_ok_and(|url| is_app_cover(app, &url)) {
            return;
        }
        let Some(path) = pending_path(app).filter(|p| loading(p).is_some()) else {
            return;
        };
        let _ = page.with_webview(move |view| {
            use webkit2gtk::{URIResponseExt, WebResourceExt, WebViewExt};
            let status = view
                .inner()
                .main_resource()
                .and_then(|r| r.response())
                .map(|r| r.status_code());
            let _marker = MARKER.lock();
            if let Some(way) = loading(&path).filter(|_| arrived(status)) {
                let _ = std::fs::write(&path, way);
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (app, page);
}

/// The page's HTTP status as WebKit received it says the site's page arrived: an error status is a page too (a
/// proxy's 502 for a server that is down), but never the site's, so it never paints.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn arrived(status: Option<u32>) -> bool {
    status.is_some_and(|s| (200..=399).contains(&s))
}

/// This opening's page arrived on the graphics card and never painted: its window may be black.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn unpainted_on_gpu(app: &AppHandle) -> bool {
    pending_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .is_some_and(|m| crate::graphics::arrived_on_gpu(&m))
}

fn pending_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join(PENDING_FILE))
}

/// The main window was just made: when the last opening never painted, its web cache goes first (the site is
/// asked for again once it is gone), and this opening is marked until the site paints.
pub fn opening(app: &AppHandle) {
    {
        let mut shown = lock(app);
        shown.load.opening();
        shown.watch += 1;
    }
    let Some(path) = pending_path(app) else {
        return;
    };
    // Linux's window opens on the cover page, which goes to the site itself once its server answers (there is no
    // HTTP cache to clear there): loading the site now would put WebKit's error page where the cover was.
    if path.exists() && separate_cover() {
        crate::health::note(
            app,
            "the last opening never painted: clearing the web cache",
        );
        let handle = app.clone();
        clear_http_cache(app, move || load_again(&handle));
    }
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&path, crate::graphics::marker());
}

/// The site, from its server again (a first load that never arrived leaves nothing to reload).
fn load_again(app: &AppHandle) {
    if let (Some(page), Some(site)) = (app.get_webview(main_window::LABEL), main_window::site(app))
    {
        let _ = page.navigate(site);
    }
}

pub fn prepare_linux_cover(app: &AppHandle, destination: Option<Url>) {
    let mut shown = lock(app);
    shown.held = false;
    shown.watch += 1;
    shown.linux = LinuxCover {
        destination,
        ..LinuxCover::default()
    };
}

pub fn blocks_site(app: &AppHandle, site: &Url) -> bool {
    opens_in_page() && !lock(app).linux_can_navigate(site)
}

pub fn open_linux_cover(
    app: &AppHandle,
    page: &tauri::Webview,
    destination: Url,
) -> Result<(), String> {
    let current = page.url().map_err(|e| e.to_string())?;
    let on_cover = is_app_cover(app, &current);
    let mut shown = lock(app);
    let previous = shown.linux.destination.as_ref().map(Url::origin);
    let next = destination.origin();
    shown.linux.destination = Some(destination);
    if on_cover && previous == Some(next) && !shown.linux.navigating {
        return Ok(());
    }
    let mut cover = if on_cover {
        Some(current)
    } else {
        shown.linux.page.clone()
    }
    .ok_or("no cover page")?;
    cover.set_query(None);
    shown.held = false;
    shown.watch += 1;
    shown.linux.checked_server = None;
    shown.linux.navigating = false;
    drop(shown);
    page.navigate(cover).map_err(|e| e.to_string())
}

/// Linux: the main window leaves the cover page for the site. Still not painted after `STUCK_AFTER`, the site loads
/// again; after another, the window goes back to the cover with `?stuck` (cover/main.ts: Try again, Copy details,
/// Show anyway). Never left on a blank page.
fn to_site(app: &AppHandle, page: &tauri::Webview) -> Result<bool, String> {
    let site = main_window::site(app).ok_or("no server chosen")?;
    let page_url = page.url().ok().filter(|url| is_app_cover(app, url));
    let (watch, mut cover, destination) = {
        let mut shown = lock(app);
        if !shown.linux_can_navigate(&site) {
            return Ok(false);
        }
        let Some(mut cover) = page_url else {
            drop(shown);
            page.navigate(site).map_err(|e| e.to_string())?;
            return Ok(true);
        };
        if shown.linux.navigating {
            return Ok(true);
        }
        cover.set_query(None);
        let destination = shown
            .linux
            .destination
            .clone()
            .filter(|url| url.origin() == site.origin())
            .unwrap_or(site);
        shown.linux.page = Some(cover.clone());
        shown.linux.navigating = true;
        shown.watch += 1;
        (shown.watch, cover, destination)
    };
    if let Err(error) = page.navigate(destination.clone()) {
        let mut shown = lock(app);
        if shown.watch == watch {
            shown.linux.navigating = false;
        }
        return Err(error.to_string());
    }
    cover.set_query(Some("stuck"));
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(STUCK_AFTER);
        let Some(page) = app.get_webview(main_window::LABEL) else {
            return;
        };
        let reload = {
            let shown = lock(&app);
            shown.watch == watch
                && shown.load.needs_reload()
                && shown.linux_can_navigate(&destination)
        };
        if !reload {
            return;
        }
        crate::health::note(&app, "not painted after 12 s: loading again");
        let _ = page.navigate(destination);
        std::thread::sleep(STUCK_AFTER);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let mut shown = lock(&handle);
            if shown.watch != watch || !shown.load.needs_reload() || shown.held {
                return;
            }
            shown.linux.navigating = false;
            drop(shown);
            crate::health::note(&handle, "not painted after 24 s: the cover again");
            let _ = page.navigate(cover);
        });
    });
    Ok(true)
}
/// Empties the web views' HTTP caches (on disk and in memory), never their cookies or the sites' storage, then
/// runs `then`. On macOS that is the default website data store's, which every web view of the app uses.
#[cfg(target_os = "macos")]
fn clear_http_cache(app: &AppHandle, then: impl FnOnce() + Send + 'static) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use std::sync::Mutex;

    let then = Mutex::new(Some(then));
    let _ = app.run_on_main_thread(move || {
        // SAFETY: WebKit's data store, on the main thread; the strings, set and date are autoreleased objects
        // used right here, and the block is copied by WebKit and called once on the main thread.
        unsafe {
            let store: *mut AnyObject = msg_send![class!(WKWebsiteDataStore), defaultDataStore];
            let kinds: [*mut AnyObject; 2] = [
                msg_send![class!(NSString), stringWithUTF8String: c"WKWebsiteDataTypeDiskCache".as_ptr()],
                msg_send![class!(NSString), stringWithUTF8String: c"WKWebsiteDataTypeMemoryCache".as_ptr()],
            ];
            let since: *mut AnyObject = msg_send![class!(NSDate), distantPast];
            if store.is_null() || kinds.iter().any(|k| k.is_null()) || since.is_null() {
                if let Some(then) = then.lock().ok().and_then(|mut t| t.take()) {
                    then();
                }
                return;
            }
            let set: *mut AnyObject = msg_send![class!(NSSet), setWithObjects: kinds.as_ptr(), count: kinds.len()];
            let done = RcBlock::new(move || {
                if let Some(then) = then.lock().ok().and_then(|mut t| t.take()) {
                    then();
                }
            });
            let _: () = msg_send![store, removeDataOfTypes: set, modifiedSince: since, completionHandler: &*done];
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn clear_http_cache(_app: &AppHandle, then: impl FnOnce() + Send + 'static) {
    then();
}

/// The cover: load the site again (the cover stays until it paints): the server is reachable again after it
/// wasn't, or it answers and the page never painted. `fresh`: with the web cache cleared first.
#[tauri::command]
pub fn cover_retry(
    app: AppHandle,
    webview: tauri::Webview,
    fresh: Option<bool>,
    why: Option<String>,
) -> Result<(), String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    let page = app.get_webview(main_window::LABEL).ok_or("no site")?;
    // A first load that never arrived leaves nothing to reload: go to the server again.
    let site = main_window::site(&app).ok_or("no server chosen")?;
    if let Some(why) = why.as_deref().filter(|w| w.len() <= 80) {
        let how = if fresh == Some(true) {
            " with the web cache cleared"
        } else {
            ""
        };
        crate::health::note(&app, &format!("{why}: loading again{how}"));
    }
    if webview.label() == main_window::LABEL {
        return to_site(&app, &page).map(|_| ());
    }
    if fresh == Some(true) {
        let handle = app.clone();
        clear_http_cache(&app, move || load_again(&handle));
        return Ok(());
    }
    page.navigate(site).map_err(|e| e.to_string())
}

/// The cover: the server open now answers at another port of its own name (its 421 `server.moved`, which
/// `checkServer` follows): the app's list keeps that address in the old one's place, and the window opens it there.
#[tauri::command]
pub fn cover_moved(app: AppHandle, webview: tauri::Webview, to: String) -> Result<(), String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    let site = main_window::site(&app).ok_or("no server chosen")?;
    let to = crate::servers::origin_of(&to).ok_or("not an address")?;
    let next: tauri::Url = to.parse().map_err(|_| "not an address")?;
    if !main_window::port_move(&next, &site) {
        return Err("not another port of the same server".into());
    }
    crate::health::note(&app, "the server answers at another port now: opening it there");
    crate::servers::replace(&app, &site.origin().ascii_serialization(), &to);
    let page = app.get_webview(main_window::LABEL).ok_or("no site")?;
    page.navigate(next).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cover_checked(
    app: AppHandle,
    webview: tauri::Webview,
    server: String,
) -> Result<bool, String> {
    if !main_on_cover(&webview) {
        return Err("only the Linux cover asks this".into());
    }
    let mut shown = lock(&app);
    if shown.held
        || main_window::site(&app).is_none_or(|site| site.origin().ascii_serialization() != server)
    {
        return Ok(false);
    }
    shown.linux.checked_server = Some(server);
    Ok(true)
}

/// Linux's cover is the window's only page: once the server answers, go to the site. The separate cover of
/// macOS and Windows leaves the site to load behind it, so it gets `false` and the site stays where it is.
#[tauri::command]
pub fn cover_reveal(app: AppHandle, webview: tauri::Webview) -> Result<bool, String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    if webview.label() == LABEL {
        return Ok(false);
    }
    to_site(&app, &webview)
}

/// The cover: which server the window opens, to ask whether it answers and to name it when it doesn't.
#[tauri::command]
pub fn cover_server(app: AppHandle, webview: tauri::Webview) -> Result<Option<String>, String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    Ok(main_window::site(&app).map(|s| s.origin().ascii_serialization()))
}

/// The cover's Copy details over a server other than the one here: the window's own story (the app's version, the
/// server it opens, what the cover did, from `window.log`), never the server here's. Async: it reads files.
#[tauri::command]
pub async fn cover_details(app: AppHandle, webview: tauri::Webview) -> Result<String, String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let server = main_window::site(&app)
            .map(|s| s.origin().ascii_serialization())
            .unwrap_or_default();
        let log = app
            .path()
            .app_log_dir()
            .ok()
            .and_then(|d| std::fs::read_to_string(d.join(crate::health::FILE)).ok())
            .unwrap_or_default();
        window_details(&crate::graphics::details(&app), &server, &log)
    })
    .await
    .map_err(|e| e.to_string())
}

/// What the window's Copy details says: the system details line, the server, the last lines of `window.log`.
pub fn window_details(details: &str, server: &str, log: &str) -> String {
    let lines: Vec<&str> = log.lines().collect();
    let tail = lines[lines.len().saturating_sub(40)..].join("\n");
    format!("{details}\nserver: {server}\n\nwindow.log:\n{tail}\n")
}

/// The cover: the person chose to see the page as it is ("Mostrar assim mesmo"), after it didn't open.
#[tauri::command]
pub fn cover_hide(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    if webview.label() != LABEL && !main_on_cover(&webview) {
        return Err("only the cover asks this".into());
    }
    crate::health::note(&app, "the page never painted: shown as it is, by hand");
    if webview.label() == main_window::LABEL {
        let site = main_window::site(&app).ok_or("no server chosen")?;
        let mut cover = webview.url().map_err(|e| e.to_string())?;
        cover.set_query(None);
        let mut shown = lock(&app);
        shown.held = false;
        shown.watch += 1;
        shown.linux.checked_server = Some(site.origin().ascii_serialization());
        shown.linux.page = Some(cover);
        let destination = shown
            .linux
            .destination
            .clone()
            .filter(|url| url.origin() == site.origin())
            .unwrap_or(site);
        drop(shown);
        return webview.navigate(destination).map_err(|e| e.to_string());
    }
    lock(&app).held = false;
    // A page that never said it painted may draw no window buttons: the system's come back with their bar.
    crate::title_bar::page_unknown(&app, "the page shows as it is");
    hide(&app);
    Ok(())
}

/// The cover: the server open now speaks an app API this app doesn't (cover/main.ts `checkVersion`). It covers the
/// page (again, when the page painted first) and stays until Show it anyway or another page.
#[tauri::command]
pub fn cover_hold(
    app: AppHandle,
    webview: tauri::Webview,
    server: String,
    problem: String,
) -> Result<bool, String> {
    let linux = opens_in_page() && webview.label() == main_window::LABEL;
    if webview.label() != LABEL && !linux {
        return Err("only the cover asks this".into());
    }
    if !matches!(problem.as_str(), "app-too-old" | "server-too-old") {
        return Err("unknown version problem".into());
    }
    if main_window::site(&app).is_none_or(|site| site.origin().ascii_serialization() != server) {
        return Ok(false);
    }
    crate::health::note(
        &app,
        "the server's app API isn't this app's: the cover stays",
    );
    if linux {
        let on_cover = main_on_cover(&webview);
        let mut shown = lock(&app);
        shown.held = true;
        shown.watch += 1;
        if shown.linux.navigating || !on_cover {
            shown.linux.navigating = false;
            let mut cover = shown.linux.page.clone().ok_or("no cover page")?;
            drop(shown);
            cover.set_query(Some(&format!("version={problem}")));
            webview.navigate(cover).map_err(|e| e.to_string())?;
        }
    } else {
        cover(&app, true);
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_navigation_needs_a_completed_check_for_this_server_and_no_hold() {
        let mut shown = Shown::default();
        let site = Url::parse("https://chat.example.com").unwrap();
        let other = Url::parse("https://other.example.com").unwrap();
        assert!(!shown.linux_can_navigate(&site));
        shown.linux.checked_server = Some(site.origin().ascii_serialization());
        assert!(shown.linux_can_navigate(&site));
        assert!(!shown.linux_can_navigate(&other));
        shown.held = true;
        assert!(!shown.linux_can_navigate(&site));
    }

    #[test]
    fn the_site_needs_a_reload_until_it_paints_once() {
        let mut load = Load::default();
        assert!(load.needs_reload());
        load.opening();
        assert!(load.needs_reload());
        load.painted();
        assert!(!load.needs_reload());
        load.opening();
        assert!(load.needs_reload());
    }

    #[test]
    fn the_windows_own_details() {
        let log: String = (1..=50).map(|n| format!("{n} 0.6.0 step {n}\n")).collect();
        let text = window_details(
            "agentes.chat 0.6.0 · macOS 15.1",
            "https://chat.example.com",
            &log,
        );
        assert!(
            text.starts_with("agentes.chat 0.6.0 · macOS 15.1\nserver: https://chat.example.com\n")
        );
        // The last 40 lines only.
        assert!(text.contains("11 0.6.0 step 11") && !text.contains("\n10 0.6.0 step 10"));
        assert!(
            window_details("agentes.chat 0.6.0 · macOS 15.1", "", "").ends_with("window.log:\n\n")
        );
    }

    #[test]
    fn only_the_sites_own_answer_says_the_page_arrived() {
        assert!(!arrived(None));
        assert!(!arrived(Some(0)));
        assert!(arrived(Some(200)));
        assert!(arrived(Some(304)));
        assert!(!arrived(Some(404)));
        assert!(!arrived(Some(502)));
    }
}
