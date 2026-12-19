//! The approval window: exactly what root froze for one ask (the approve page's own text, from the approve uid's
//! local socket), time left, and Approve / Deny with the security key. Approve from the notification starts the key
//! at once (PIN first when the key needs one for user verification, then "Touch your key"); Review waits for a click.
//! Enter in the PIN field submits the last decision selected, even if the field was empty at the click.
//! Root verifies the answer over the local socket. The window shows the next open ask and closes after the last.
//! "View in Aico" opens the grants history. Every step goes to the unit journal (never the PIN), and every failure shows in the window.
//! The signing handover also asks the key for its unlock secret (hmac-secret, sealed to root: seal.rs); it is never
//! logged or written anywhere.

use crate::fido::{self, Fido};
use crate::key::Key;
use crate::tray_keys::TrayKeys;
use crate::{browser, proto};
use gtk::glib;
use gtk::prelude::*;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

static FIDO: OnceLock<Result<Fido, String>> = OnceLock::new();
static WAITING_DEV: Mutex<Option<usize>> = Mutex::new(None); // the key handle while it waits for the touch
static ID8: OnceLock<String> = OnceLock::new();

fn fido_lib() -> Result<&'static Fido, String> {
    FIDO.get_or_init(|| Fido::load().map_err(|e| format!("{e:?}"))).as_ref().map_err(Clone::clone)
}

/// The look of a window of this app (after gtk::init): dark theme, the shared CSS, plus `extra`.
pub fn style(extra: &str) {
    #[allow(deprecated)] // the colours below are explicit; this keeps built-in widgets (menus, selection) dark too
    if let Some(settings) = gtk::Settings::default() {
        settings.set_gtk_application_prefer_dark_theme(true);
    }
    let provider = gtk::CssProvider::new();
    provider.load_from_data(&format!("{CSS}{extra}"));
    if let Some(display) = gtk::gdk::Display::default() {
        gtk::style_context_add_provider_for_display(&display, &provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
}

/// One journal line for this window: "window 1a2b3c4d: <what happened>".
pub fn log(msg: impl AsRef<str>) {
    eprintln!("window {}: {}", ID8.get().map_or("-", String::as_str), msg.as_ref());
}

// Aico's palette (status and approve page tokens): dark, low glare, whatever the desktop theme is.
const CSS: &str = "
window.ns-win { background-color: #0b0d11; color: #e7e2d6; }
window.ns-win.ns-approval-card { border-top: 3px solid #e5a647; }
window.ns-win.ns-popover { border-radius: 12px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6), 0 0 0 1px #2b2f36; }
window.ns-popover .titlebar { min-height: 0; padding: 0; border: none; background: none; box-shadow: none; }
.ns-win label { color: #e7e2d6; }
.ns-win label.ns-brand { color: #e5a647; font-size: 0.82em; font-weight: 600; letter-spacing: 1px; }
.ns-win label.ns-left { color: #aaa9a6; font-size: 0.9em; }
.ns-approval-card label.ns-left { color: #ffd185; background-color: #312719; border-radius: 8px; padding: 4px 8px; }
.ns-win label.ns-left-low { color: #ffbd52; font-weight: bold; }
.ns-win label.ns-title { font-size: 1.55em; font-weight: bold; }
.ns-win label.ns-lead { color: #d1cec7; }
.ns-win expander-widget title label { color: #aaa9a6; font-weight: normal; }
.ns-win expander-widget title expander { color: #aaa9a6; }
.ns-win label.ns-dt { color: #aaa9a6; font-size: 0.92em; }
.ns-win label.ns-dd { font-size: 0.92em; }
.ns-win label.ns-fingerprint { font-family: monospace; font-size: 1.18em; font-weight: bold; letter-spacing: 1px; color: #ffd185; }
.ns-key { background-color: #1c1f24; border: 1px solid #2b2f36; border-radius: 10px; padding: 14px 16px; }
.ns-key.ns-wait { background-color: #152238; border-color: #35507f; }
.ns-key.ns-ok { background-color: #12291d; border-color: #2f6b49; }
.ns-key.ns-bad { background-color: #341719; border-color: #7a3a44; }
.ns-win label.ns-khead { font-size: 1.2em; font-weight: bold; }
.ns-win label.ns-ksub { color: #d1cec7; }
.ns-icon { color: #83b6ff; }
.ns-icon.ns-ok { color: #7ad68a; }
.ns-icon.ns-bad { color: #ff6f6f; }
.ns-win entry.ns-pin { background-color: #0b0d11; background-image: none; color: #e7e2d6; border: 1px solid #4a5468;
  border-radius: 8px; min-height: 38px; padding: 0 10px; font-size: 1.2em; caret-color: #e7e2d6; box-shadow: none; outline: none; }
.ns-win entry.ns-pin:focus-within { border-color: #ffbd52; }
.ns-win entry.ns-pin:focus-within placeholder { opacity: 0; }
.ns-win button { background-image: none; background-color: #1c1f24; color: #e7e2d6; border: 1px solid #4a5468;
  border-radius: 8px; padding: 8px 16px; box-shadow: none; text-shadow: none; min-height: 24px; }
.ns-win button:hover { background-color: #2b2f36; }
.ns-win:not(:backdrop) button:focus-visible { outline: 2px solid #ffbd52; outline-offset: 2px; }
.ns-win button:disabled { opacity: 0.5; }
.ns-win button.ns-decision { min-width: 64px; font-weight: bold; }
.ns-win button.ns-go { background-color: #e5a647; border-color: #e5a647; color: #0b0d11; }
.ns-win button.ns-go:hover { background-color: #ffbd52; }
.ns-win button.ns-go label, .ns-win button label { color: inherit; }
.ns-win button.ns-flat { background-color: transparent; border-color: transparent; color: #83b6ff; }
.ns-win button.ns-flat:hover { background-color: #1c1f24; }
";

enum Msg {
    NeedPin { retries: Option<i32>, wrong: bool },
    Touch,
    Posted,
    Outcome(Value),
    /// The ask was fetched again just before signing and can't be signed as shown: new text, or no longer open.
    Refreshed(Value),
    Failed(String),
}

/// What the key panel shows.
enum Panel {
    Hidden,
    Working(&'static str),
    Pin { retries: Option<i32>, wrong: bool },
    Touch,
    Done { ok: bool, head: String, text: String },
    Note(String),
    Failed(String),
}

struct Ui {
    win: gtk::Window,
    body: gtk::Box,
    scroll: gtk::ScrolledWindow,
    brand: gtk::Label,
    left: gtk::Label,
    title: gtk::Label,
    lead: gtk::Label,
    details_box: gtk::Expander,
    details: gtk::Grid,
    key: gtk::Box,
    icon: gtk::Image,
    spinner: gtk::Spinner,
    khead: gtk::Label,
    ksub: gtk::Label,
    pin: gtk::Entry,
    approve: gtk::Button,
    deny: gtk::Button,
    browser: gtk::Button,
}

#[derive(Default)]
struct State {
    id: String,
    ask: Value,
    done: HashSet<String>,
    answered: u32,
    remaining: u32,
    busy: bool,
    pin_shown: bool,
    pin_for: Option<&'static str>,
    leaving: bool,
    checking: bool,
    first_url: String, // the notifier's link for the first ask (built from the site file and root's list)
}

/// The grants page for the ask shown. The daemon passes the first URL to its child process.
fn page_url(st: &State) -> String {
    let kind = s(&st.ask, "kind");
    if st.done.is_empty() && st.first_url.starts_with("https://") {
        return st.first_url.clone();
    }
    crate::ask_url(kind, &st.id)
}

type Shared = Rc<(Ui, RefCell<State>, async_channel::Sender<Msg>)>;

fn label(text: &str, class: &str) -> gtk::Label {
    let l = gtk::Label::new(Some(text));
    l.set_wrap(true);
    l.set_wrap_mode(gtk::pango::WrapMode::WordChar);
    l.set_xalign(0.0);
    l.set_selectable(true);
    l.set_can_focus(false);
    if !class.is_empty() {
        l.add_css_class(class);
    }
    l
}

fn classes(w: &impl IsA<gtk::Widget>, on: &[&str], all: &[&str]) {
    let w = w.as_ref();
    for c in all {
        w.remove_css_class(c);
    }
    for c in on {
        w.add_css_class(c);
    }
}

fn clear(c: &gtk::Grid) {
    while let Some(w) = c.first_child() {
        c.remove(&w);
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn now() -> f64 {
    crate::daemon::now()
}

fn left_secs(ask: &Value) -> f64 {
    ask["expires"].as_f64().unwrap_or(0.0) - now()
}

fn left_text(left: f64) -> String {
    if left <= 0.0 {
        "Expired".into()
    } else if left < 60.0 {
        format!("Expires in {} s", left.ceil() as i64)
    } else {
        format!("Expires in {} min", (left / 60.0).round() as i64)
    }
}

fn signable(ask: &Value) -> bool {
    ask["state"] == "pending" && ask["challenges"].is_object() && ask["local"].is_null()
}

/// What the owner reads on the card. Root's challenges are not in it: they may change (a batch joining) without the text.
fn card_text(ask: &Value) -> Vec<&Value> {
    ["title", "lead", "details", "yes"].iter().map(|k| &ask[*k]).collect()
}

/// Whether a fresh copy of the ask may be signed for the card on screen: it must still be signable and read the same.
/// Its `challenges` are then the ones to sign, since a joined batch rebinds them.
fn same_card(shown: &Value, fresh: &Value) -> bool {
    signable(fresh) && card_text(shown) == card_text(fresh)
        && shown["prf"].is_null() == fresh["prf"].is_null()
        && ["id", "kind", "grant"].iter().all(|k| shown[*k] == fresh[*k])
}

fn buttons(app: &Shared) {
    let (ui, state) = (&app.0, app.1.borrow());
    let ok = signable(&state.ask) && !state.busy;
    let denying = state.pin_for == Some("deny");
    if denying {
        ui.approve.remove_css_class("ns-go");
        ui.deny.add_css_class("ns-go");
    } else {
        ui.deny.remove_css_class("ns-go");
        ui.approve.add_css_class("ns-go");
    }
    ui.approve.set_sensitive(ok);
    ui.deny.set_sensitive(ok);
    ui.browser.set_sensitive(!page_url(&state).is_empty());
}

fn pin_instruction(decision: Option<&str>) -> &'static str {
    if decision == Some("deny") { "Press Enter to deny this request." } else { "Press Enter to approve this request." }
}

fn panel(app: &Shared, p: Panel) {
    let ui = &app.0;
    let all = ["ns-wait", "ns-ok", "ns-bad"];
    let (tone, icon, spin, head, sub, pin): (&str, &str, bool, String, String, bool) = match p {
        Panel::Hidden => {
            ui.key.set_visible(false);
            app.1.borrow_mut().pin_shown = false;
            return;
        }
        Panel::Working(t) => ("ns-wait", "", true, t.into(), String::new(), false),
        Panel::Pin { retries, wrong } => {
            let instruction = pin_instruction(app.1.borrow().pin_for);
            let tries = match retries {
                Some(n) if n <= 3 => format!(" {n} tries left before the key locks."),
                Some(n) => format!(" {n} tries left."),
                None => String::new(),
            };
            if wrong {
                ("ns-bad", "dialog-password-symbolic", false, "Wrong PIN".into(), format!("Try again.{tries} {instruction}"), true)
            } else {
                ("", "dialog-password-symbolic", false, "Enter your security key PIN".into(),
                 instruction.into(), true)
            }
        }
        Panel::Touch => {
            let action = if app.1.borrow().pin_for == Some("deny") { "deny" } else { "approve" };
            ("ns-wait", "dialog-password-symbolic", false, format!("Touch your key to {action}"), String::new(), false)
        }
        Panel::Done { ok, head, text } => (if ok { "ns-ok" } else { "" }, if ok { "emblem-ok-symbolic" } else { "action-unavailable-symbolic" },
                                           false, head, text, false),
        Panel::Note(t) => ("", "dialog-information-symbolic", false, t, String::new(), false),
        Panel::Failed(t) => ("ns-bad", "dialog-error-symbolic", false, "Not sent".into(), t, false),
    };
    classes(&ui.key, &[tone].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>(), &all);
    let icon_tone = match tone { "ns-ok" => "ns-ok", "ns-bad" => "ns-bad", _ => "" };
    classes(&ui.icon, &[icon_tone].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>(), &["ns-ok", "ns-bad"]);
    ui.icon.set_icon_name(Some(icon).filter(|i| !i.is_empty()));
    ui.icon.set_pixel_size(48); // the old Dialog icon size
    ui.icon.set_visible(!icon.is_empty() && !spin);
    ui.spinner.set_visible(spin);
    ui.spinner.set_spinning(spin);
    ui.khead.set_text(&head);
    ui.ksub.set_text(&sub);
    ui.ksub.set_visible(!sub.is_empty());
    if !pin { ui.pin.set_text(""); }
    ui.pin.set_visible(pin);
    ui.key.set_visible(true);
    app.1.borrow_mut().pin_shown = pin;
    if pin {
        ui.pin.set_text("");
        ui.pin.grab_focus();
    }
    fit(app);
}

/// Fit the content (all of it up to 520 px, then it scrolls), with no leftover space from the last state. Measured
/// once layout has settled, so an opened Details or a longer message is counted.
/// Narrow, so it sits in the screen's right-hand corner by the tray and never over the middle.
const WIDTH: i32 = 460;

fn fit(app: &Shared) {
    // the content's width at the window's real width (the outer box has 20 px margins), not what the scroll area
    // holds while the window is still the size of its first, everything-visible layout
    fn apply(ui: &Ui) {
        let (_, natural, _, _) = ui.body.measure(gtk::Orientation::Vertical, ui.body.width().max(WIDTH - 40));
        ui.scroll.set_min_content_height(-1);
        ui.scroll.set_max_content_height(natural.clamp(1, 520));
        ui.scroll.set_min_content_height(natural.min(520));
        ui.win.set_default_size(WIDTH, 1);
    }
    let a2 = app.clone();
    glib::idle_add_local_once(move || {
        apply(&a2.0);
        let a3 = a2.clone();
        glib::timeout_add_local_once(Duration::from_millis(120), move || apply(&a3.0)); // after the panel's own relayout
    });
}

fn render(app: &Shared) {
    let ui = &app.0;
    let state = app.1.borrow();
    let a = &state.ask;
    let open = state.remaining;
    let total = state.answered + 1 + open;
    ui.brand.set_text(&if total > 1 { format!("AICO APPROVAL · {} OF {total}", state.answered + 1) } else {
        "AICO APPROVAL".into()
    });
    ui.win.set_title(Some(&format!("Aico: {}", s(a, "title"))));
    ui.title.set_text(s(a, "title"));
    ui.lead.set_text(s(a, "lead"));
    ui.lead.set_visible(!s(a, "lead").is_empty());
    clear(&ui.details);
    for (i, row) in a["details"].as_array().cloned().unwrap_or_default().iter().enumerate() {
        let k = label(row[0].as_str().unwrap_or(""), "ns-dt");
        k.set_yalign(0.0);
        k.set_max_width_chars(22);
        let v = label(row[1].as_str().unwrap_or(""), "ns-dd");
        if i == 0 && s(a, "grant").ends_with("-enroll") {
            v.add_css_class("ns-fingerprint");
        }
        v.set_hexpand(true);
        ui.details.attach(&k, 0, i as i32, 1, 1);
        ui.details.attach(&v, 1, i as i32, 1, 1);
    }
    ui.details_box.set_expanded(a["kind"] == "elevate");
    tick_left(ui, a);
    let (pending, local) = (a["state"] == "pending", a["local"].as_str().map(str::to_string));
    let ended = outcome_label(a);
    let detail = s(a, "text").to_string();
    let ok = matches!(s(a, "state"), "applied" | "approved" | "no-op");
    drop(state);
    ui.win.set_visible(true);
    if !pending {
        panel(app, Panel::Done { ok, head: ended, text: detail });
    } else if let Some(why) = local {
        panel(app, Panel::Note(why));
    } else {
        panel(app, Panel::Hidden);
    }
    fit(app);
    buttons(app);
}

fn tick_left(ui: &Ui, ask: &Value) {
    ui.left.set_visible(ask["state"] == "pending");
    let left = left_secs(ask);
    ui.left.set_text(&left_text(left));
    let low = left < 120.0;
    classes(&ui.left, if low { &["ns-left-low"] } else { &[] }, &["ns-left-low"]);
}

/// Work on the key and with root, off the UI thread.
fn worker(tx: async_channel::Sender<Msg>, ask: Value, decision: &'static str, pin: Option<String>) {
    let fail = |text: &str| {
        log(format!("not sent: {text}"));
        let _ = tx.send_blocking(Msg::Failed(text.into()));
    };
    // Root rebinds the challenge when another ask joins a batch after this card opened, so sign only a fresh copy.
    let ask = match proto::ask(s(&ask, "id")) {
        Ok(fresh) if same_card(&ask, &fresh) => fresh,
        Ok(fresh) if fresh.get("error").is_none() => {
            log(format!("{decision}: the ask changed since the card opened; showing it again"));
            let _ = tx.send_blocking(Msg::Refreshed(fresh));
            return;
        }
        Ok(fresh) => return fail(&format!("Couldn't re-check the ask with root: {}. Nothing was sent.", s(&fresh, "error"))),
        Err(e) => return fail(&format!("Couldn't re-check the ask with root ({e}). Nothing was sent.")),
    };
    log(format!("{decision}: looking for the security key"));
    let dev = match Key::find(fido_lib(), &|m| log(m)) {
        Ok(d) => d,
        Err(text) => return fail(&text),
    };
    let builtin_uv = dev.has_uv();
    let has_pin = dev.has_pin();
    log(format!("key {}: PIN set {has_pin}, built-in verification {builtin_uv}, PIN tries left {:?}", dev.path(), dev.pin_retries()));
    if !builtin_uv && !has_pin {
        return fail("This key has no PIN, so it can't verify you here. Check the request in Aico.");
    }
    if !builtin_uv && pin.is_none() {
        log("PIN needed: asking for it");
        let _ = tx.send_blocking(Msg::NeedPin { retries: dev.pin_retries(), wrong: false });
        return;
    }
    let id = s(&ask, "id").to_string();
    let Some(keys) = TrayKeys::for_card(&ask, decision) else {
        return fail("This request doesn’t match the desktop approval settings. Check the request in Aico.");
    };
    // the signing handover: the key's unlock secret too (hmac-secret with the browser's PRF salt, seal.rs)
    let want_prf = decision == "approve" && ask["prf"].is_object();
    let hmac_salt = if want_prf {
        match ask["prf"]["salt"].as_str().and_then(proto::unb64url) {
            Some(v) if v.len() == 32 => Some(crate::seal::prf_salt(&v)),
            _ => return fail("Root's unlock request for this signing is malformed. Check the request in Aico."),
        }
    } else {
        None
    };
    log("waiting for a touch on the connected security key");
    let _ = tx.send_blocking(Msg::Touch);
    let asked = Instant::now();
    *WAITING_DEV.lock().unwrap() = dev.handle();
    let res = keys.sign(|target| match &dev {
        Key::Real(device) => target.matches(device),
        #[cfg(debug_assertions)]
        Key::Fake(_) => false,
    }, |target| dev.assert(&target.host, &proto::sha256(&target.client_data), &target.creds,
                           pin.as_deref(), true, hmac_salt.as_ref()));
    drop(pin);
    *WAITING_DEV.lock().unwrap() = None;
    let (a, cdj) = match res {
        Ok(a) => a,
        Err(fido::Error::Code(c, msg)) => {
            log(format!("key answered with error {c:#x} ({msg}) after {:.0} ms", asked.elapsed().as_secs_f64() * 1000.0));
            return match c {
                fido::ERR_PIN_INVALID => {
                    let _ = tx.send_blocking(Msg::NeedPin { retries: dev.pin_retries(), wrong: true });
                }
                fido::ERR_PIN_AUTH_INVALID | fido::ERR_PIN_REQUIRED | fido::ERR_PIN_NOT_SET => {
                    let _ = tx.send_blocking(Msg::NeedPin { retries: dev.pin_retries(), wrong: false });
                }
                fido::ERR_PIN_AUTH_BLOCKED => fail("Too many wrong PINs in a row. Unplug the key, plug it back in, then try again."),
                fido::ERR_PIN_BLOCKED => fail("The PIN is blocked on this key. Try another registered key."),
                fido::ERR_NO_CREDENTIALS if matches!(s(&ask, "grant"), "phone-enroll" | "browser-enroll") =>
                    fail("Use the key already trusted by the tray. You can swap keys with this window open."),
                fido::ERR_NO_CREDENTIALS => fail("This key isn’t registered for this request. Plug in a trusted key and try again."),
                fido::ERR_ACTION_TIMEOUT => fail("No touch in time, so nothing was sent. Try again."),
                fido::ERR_KEEPALIVE_CANCEL => fail("The key stopped waiting, so nothing was sent. Try again."),
                fido::ERR_OPERATION_DENIED => fail("The key turned it down, so nothing was sent."),
                fido::ERR_UV_BLOCKED => fail("The key's own check is blocked. Check the request in Aico."),
                fido::ERR_RX => fail("The key stopped answering. Check it's plugged in, then try again."),
                _ => fail(&format!("The key said: {msg}. Nothing was sent. Try again.")),
            };
        }
        Err(e) => {
            log(format!("key error {e:?}"));
            return fail("The key stopped answering. Try again.");
        }
    };
    let touched = Instant::now();
    log(format!("key answered after {:.0} ms; sending to root", asked.elapsed().as_secs_f64() * 1000.0));
    let mut msg = proto::answer(&id, decision, &a.credential_id, &a.auth_data, cdj, &a.signature);
    if want_prf {
        let secret = a.hmac_secret.as_ref().filter(|v| v.len() == 32);
        if secret.is_none() {
            return fail("This key gave no unlock secret, so it can't sign. Nothing was sent. Try another registered key.");
        }
        if let Some(secret) = secret {
            match crate::seal::seal_prf(secret, s(&ask["prf"], "transport"), &id, &proto::b64url(&a.credential_id)) {
                Ok(v) => msg["prf"] = v,
                Err(e) => return fail(&format!("The unlock secret couldn't be sealed for root ({e}). Nothing was sent.")),
            }
        }
    }
    drop(a);
    let posted = match proto::call(&msg) {
        Ok(v) if v["code"] == 200 => v,
        Ok(v) => return fail(&format!("Root's service refused it: {}.", s(&v, "error"))),
        Err(e) => return fail(&format!("Root's service didn't answer ({e}). Check the request in Aico.")),
    };
    // The grants service returns the verified decision directly. Older services may
    // acknowledge receipt first, in which case follow the existing status protocol.
    if matches!(s(&posted, "state"), "approved" | "denied" | "applied") {
        let _ = tx.send_blocking(Msg::Outcome(posted));
        return;
    }
    let _ = tx.send_blocking(Msg::Posted);
    let aid = s(&posted, "answer_id").to_string();
    log(format!("answer {aid} posted; waiting for root"));
    let until = Instant::now() + Duration::from_secs(20);
    while Instant::now() < until {
        std::thread::sleep(Duration::from_millis(150));
        let Ok(st) = proto::status(&id) else { continue };
        let rejected = st["rejected_answers"].as_array().is_some_and(|r| r.iter().any(|x| x.as_str() == Some(aid.as_str())));
        if st["state"] == "pending" && rejected {
            return fail("Your key's answer didn't check out, so nothing was done. Try again.");
        }
        if st["state"] != "pending" {
            log(format!("{decision}: root recorded {} {:.0} ms after the key answered", s(&st, "state"),
                        touched.elapsed().as_secs_f64() * 1000.0));
            let _ = tx.send_blocking(Msg::Outcome(st));
            return;
        }
    }
    fail("No confirmation yet. Check the request in Aico before trying again.");
}

impl State {
    /// An empty PIN changes what Enter will do, without starting another key operation.
    fn begin_decision(&mut self, decision: &'static str, pin: Option<&str>) -> bool {
        self.pin_for = Some(decision);
        self.busy = pin != Some("");
        self.busy
    }
}

/// Approve or Deny pressed, or Enter in the PIN field: with the PIN field showing, its text is the PIN.
fn act(app: &Shared, decision: &'static str) {
    let pin;
    {
        let mut st = app.1.borrow_mut();
        if st.busy || !signable(&st.ask) {
            log(format!("{decision} ignored: {}", if st.busy { "already working" } else { "this ask can't be signed here" }));
            return;
        }
        pin = st.pin_shown.then(|| {
            let text = app.0.pin.text().to_string();
            app.0.pin.set_text("");
            text
        });
        if !st.begin_decision(decision, pin.as_deref()) {
            let instruction = pin_instruction(st.pin_for);
            drop(st);
            log(format!("{decision} pressed with an empty PIN field"));
            buttons(app);
            app.0.ksub.set_text(instruction);
            app.0.pin.grab_focus();
            return;
        }
        if pin.is_some() {
            log(format!("PIN submitted for {decision}"));
        }
    }
    buttons(app);
    panel(app, Panel::Working("Looking for your security key..."));
    let (tx, ask) = (app.2.clone(), app.1.borrow().ask.clone());
    std::thread::spawn(move || worker(tx, ask, decision, pin));
}

fn finish(app: &Shared, wait_ms: u64) {
    if std::mem::replace(&mut app.1.borrow_mut().leaving, true) {
        return;
    }
    let a2 = app.clone();
    glib::timeout_add_local_once(Duration::from_millis(wait_ms), move || next(&a2));
}

/// The next open ask (oldest deadline first, never one this window already handled), or close.
fn next(app: &Shared) {
    let skip: HashSet<String> = { let st = app.1.borrow(); st.done.iter().cloned().chain([st.id.clone()]).collect() };
    let app = app.clone();
    glib::spawn_future_local(async move {
        let found = gtk::gio::spawn_blocking(move || {
            let ids: Vec<_> = proto::open_ids().into_iter().filter(|id| !skip.contains(id)).collect();
            let count = ids.len();
            ids.into_iter().find_map(|id| {
                let ask = proto::ask(&id).ok()?;
                (ask["state"] == "pending").then_some((id, ask, count))
            })
        }).await;
        let Ok(Some((id, ask, count))) = found else { quit("no more open asks"); return };
        log(format!("next open ask {}", &id[..8]));
        {
            let mut st = app.1.borrow_mut();
            let old = std::mem::replace(&mut st.id, id);
            st.done.insert(old);
            st.remaining = count as u32 - 1;
            st.ask = ask;
            st.pin_for = None;
            st.busy = false;
            st.leaving = false;
        }
        render(&app);
        app.0.approve.grab_focus();
    });
}

fn quit(why: &str) {
    log(format!("closed: {why}"));
    let waiting = WAITING_DEV.lock().unwrap(); // held across cancel: the worker clears it before the device is freed
    if let (Some(h), Ok(lib)) = (*waiting, fido_lib()) {
        fido::cancel(lib, h);
    }
    std::process::exit(0);
}

fn on_msg(app: &Shared, msg: Msg) {
    match msg {
        Msg::NeedPin { retries, wrong } => {
            app.1.borrow_mut().busy = false;
            buttons(app);
            panel(app, Panel::Pin { retries, wrong });
        }
        Msg::Touch => panel(app, Panel::Touch),
        Msg::Posted => panel(app, Panel::Working("Sent. Root is checking it...")),
        Msg::Outcome(st) => {
            let state = s(&st, "state").to_string();
            let ok = matches!(state.as_str(), "approved" | "applied" | "no-op");
            let head = if ok { "Approved".to_string() } else { outcome_label(&st) };
            panel(app, Panel::Done { ok, head, text: s(&st, "text").to_string() });
            {
                let mut a = app.1.borrow_mut();
                a.answered += 1;
                a.ask["state"] = Value::String(state);
            }
            buttons(app);
            finish(app, 900);
        }
        Msg::Refreshed(fresh) => {
            let open = signable(&fresh);
            {
                let mut st = app.1.borrow_mut();
                st.busy = false;
                st.pin_for = None;
                st.ask = fresh;
            }
            render(app);
            if open {
                panel(app, Panel::Note("This ask changed while it was open. Review the changes before deciding.".into()));
            } else if app.1.borrow().ask["state"] != "pending" {
                finish(app, 2500);
            }
        }
        Msg::Failed(text) => {
            app.1.borrow_mut().busy = false;
            panel(app, Panel::Failed(text));
            buttons(app);
        }
    }
}

fn outcome_label(st: &Value) -> String {
    match s(st, "state") {
        _ if !st["error"].is_null() => "Couldn’t load this request. Reopen it from the tray.".into(),
        "revoked" => "Withdrawn".into(),
        "expired" => "Expired".into(),
        "approved" => "Approved".into(),
        "applied" => "Applied".into(),
        "denied" => "Denied".into(),
        _ if !s(st, "label").is_empty() => s(st, "label").into(),
        _ => "Request closed".into(),
    }
}

/// Tick locally. A slow service must never block PIN entry, Close or the countdown.
fn watch_status(app: &Shared) {
    let app = app.clone();
    glib::timeout_add_local(Duration::from_secs(1), move || {
        let id = {
            let mut st = app.1.borrow_mut();
            tick_left(&app.0, &st.ask);
            if st.busy || st.checking || st.ask["state"] != "pending" || st.leaving ||
                (!(now() as u64).is_multiple_of(2) && left_secs(&st.ask) > 0.0) {
                return glib::ControlFlow::Continue;
            }
            st.checking = true;
            st.id.clone()
        };
        let app = app.clone();
        glib::spawn_future_local(async move {
            let request = id.clone();
            let result = gtk::gio::spawn_blocking(move || proto::status_ui(&request)).await;
            let mut current = app.1.borrow_mut();
            current.checking = false;
            let Ok(Ok(st)) = result else { return };
            if current.id != id || current.busy || current.leaving || !st["state"].is_string() || st["state"] == "pending" {
                return;
            }
            current.ask["state"] = st["state"].clone();
            drop(current);
            panel(&app, Panel::Done { ok: matches!(s(&st, "state"), "applied" | "approved" | "no-op"),
                                      head: outcome_label(&st), text: s(&st, "text").to_string() });
            buttons(&app);
            finish(&app, 2500);
        });
        glib::ControlFlow::Continue
    });
}

/// `passive`: opened because an ask arrived, not by a click: shows without taking the keyboard, and takes it (into the
/// PIN field when one is up) once the owner clicks anywhere on it.
pub fn run(id: &str, review: bool, fallback_url: &str, passive: bool) -> i32 {
    let t0 = Instant::now();
    if !proto::valid_id(id) {
        eprintln!("window: bad id");
        return 64;
    }
    let _ = ID8.set(id[..8].to_string());
    crate::set_status_host(fallback_url);
    let first = proto::ask(id).unwrap_or_else(|e| serde_json::json!({"id": id, "error": e}));
    if gtk::init().is_err() {
        log("no display");
        return 2;
    }
    style("");
    let main = glib::MainLoop::new(None, false);
    let win = gtk::Window::new();
    win.add_css_class("ns-win");
    win.add_css_class("ns-approval-card");
    win.set_default_size(WIDTH, -1);
    crate::icons::set_default_window_icon();
    let outer = gtk::Box::new(gtk::Orientation::Vertical, 14);
    outer.set_margin_top(20);
    outer.set_margin_bottom(20);
    outer.set_margin_start(20);
    outer.set_margin_end(20);
    let head = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    let brand = label("AICO APPROVAL", "ns-brand");
    brand.set_hexpand(true);
    let left = label("", "ns-left");
    left.set_xalign(1.0);
    head.append(&brand);
    head.append(&left);
    let title = label("", "ns-title");
    let lead = label("", "ns-lead");
    let details = gtk::Grid::new();
    details.set_column_spacing(16);
    details.set_row_spacing(6);
    details.set_margin_top(8);
    let details_box = gtk::Expander::new(Some("Details"));
    details_box.set_child(Some(&details));
    let body = gtk::Box::new(gtk::Orientation::Vertical, 12);
    for w in [title.upcast_ref::<gtk::Widget>(), lead.upcast_ref(), details_box.upcast_ref()] {
        body.append(w);
    }
    let scroll = gtk::ScrolledWindow::new();
    scroll.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
    scroll.set_propagate_natural_height(true);
    scroll.set_max_content_height(520);
    scroll.set_child(Some(&body));
    // the key panel: PIN, touch, sending, the result or what went wrong
    let key = gtk::Box::new(gtk::Orientation::Horizontal, 14);
    key.add_css_class("ns-key");
    let icon = gtk::Image::new();
    icon.add_css_class("ns-icon");
    icon.set_valign(gtk::Align::Start);
    let spinner = gtk::Spinner::new();
    spinner.set_size_request(32, 32);
    spinner.set_valign(gtk::Align::Start);
    let ktext = gtk::Box::new(gtk::Orientation::Vertical, 6);
    ktext.set_hexpand(true);
    let khead = label("", "ns-khead");
    let ksub = label("", "ns-ksub");
    for l in [&khead, &ksub] {
        l.set_max_width_chars(34); // wrap inside the card without moving the decision buttons sideways
    }
    let pin = gtk::Entry::new();
    pin.add_css_class("ns-pin");
    pin.set_visibility(false);
    pin.set_input_purpose(gtk::InputPurpose::Pin);
    pin.set_placeholder_text(Some("PIN"));
    pin.set_max_width_chars(16);
    pin.set_halign(gtk::Align::Start);
    for w in [khead.upcast_ref::<gtk::Widget>(), ksub.upcast_ref(), pin.upcast_ref()] {
        ktext.append(w);
    }
    key.append(&icon);
    key.append(&spinner);
    key.append(&ktext);
    let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    let approve = gtk::Button::with_label("Approve");
    let deny = gtk::Button::with_label("Deny");
    approve.add_css_class("ns-decision");
    deny.add_css_class("ns-decision");
    let browser_b = gtk::Button::with_label("View in Aico");
    browser_b.add_css_class("ns-flat");
    let close = gtk::Button::with_label("Close");
    close.add_css_class("ns-flat");
    let gap = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    gap.set_hexpand(true);
    for w in [approve.upcast_ref::<gtk::Widget>(), deny.upcast_ref(), gap.upcast_ref(), browser_b.upcast_ref(), close.upcast_ref()] {
        row.append(w);
    }
    for w in [head.upcast_ref::<gtk::Widget>(), scroll.upcast_ref(), key.upcast_ref(), row.upcast_ref()] {
        outer.append(w);
    }
    win.set_child(Some(&outer));
    let (tx, rx) = async_channel::unbounded::<Msg>(); // worker results to the GTK thread
    let ui = Ui { win: win.clone(), body, scroll, brand, left, title, lead, details_box, details, key, icon, spinner, khead,
                  ksub, pin, approve, deny, browser: browser_b };
    let remaining = proto::open_ids().iter().filter(|x| x.as_str() != id).count() as u32;
    let state = State { id: id.into(), ask: first, remaining, first_url: fallback_url.into(), ..Default::default() };
    let app: Shared = Rc::new((ui, RefCell::new(state), tx));
    {
        let a2 = app.clone();
        glib::spawn_future_local(async move {
            while let Ok(m) = rx.recv().await {
                on_msg(&a2, m);
            }
        });
    }
    {
        let a2 = app.clone();
        app.0.approve.connect_clicked(move |_| {
            log("Approve pressed");
            act(&a2, "approve");
        });
        let a2 = app.clone();
        app.0.deny.connect_clicked(move |_| {
            log("Deny pressed");
            act(&a2, "deny");
        });
        let a2 = app.clone();
        app.0.browser.connect_clicked(move |_| {
            browser::open(&page_url(&a2.1.borrow()));
            quit("Open in browser");
        });
        close.connect_clicked(|_| quit("Close pressed"));
        let a2 = app.clone();
        app.0.pin.connect_activate(move |_| {
            log("Enter in the PIN field");
            let decision = a2.1.borrow().pin_for;
            if let Some(d) = decision {
                act(&a2, d);
            }
        });
        win.connect_close_request(|_| {
            quit("window closed");
            glib::Propagation::Proceed
        });
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture); // before the PIN field sees it, as the window's own handler did
        keys.connect_key_pressed(|_, key, _, _| {
            if key == gtk::gdk::Key::Escape {
                quit("Escape pressed");
            }
            glib::Propagation::Proceed
        });
        win.add_controller(keys);
        let click_at = std::env::var("AICO_CLICK_AT").ok().and_then(|v| v.parse::<f64>().ok());
        win.connect_map(move |_| {
            let since = click_at.map(|c| format!(", {:.0} ms after the click", (now() - c) * 1000.0)).unwrap_or_default();
            log(format!("shown {:.0} ms after start{since}", t0.elapsed().as_secs_f64() * 1000.0));
        });
    }
    {
        let a2 = app.clone();
        app.0.details_box.connect_expanded_notify(move |e| {
            log(if e.is_expanded() { "Details opened" } else { "Details closed" });
            fit(&a2);
        });
    }
    // `passive`: never takes the keyboard from what the owner is typing
    crate::anchor::place(&win, crate::anchor::Opts { passive, ..Default::default() });
    render(&app);
    if app.1.borrow().ask.get("error").is_some() {
        let e = s(&app.1.borrow().ask, "error").to_string();
        log(format!("ask not loaded: {e}"));
        panel(&app, Panel::Failed(format!("Couldn't load this ask ({e}). Check the request in Aico.")));
        buttons(&app);
    }
    {
        let a2 = app.clone();
        win.connect_is_active_notify(move |w| {
            // a click on the card: straight into the PIN field when the key wants one
            if w.is_active() && WidgetExt::is_visible(&a2.0.pin) && a2.0.pin.is_sensitive() {
                a2.0.pin.grab_focus();
            }
        });
    }
    if passive {
        log("shown without focus (an ask arrived)");
    } else {
        win.present();
    }
    app.0.approve.grab_focus();
    watch_status(&app);
    // An ask that arrived on its own never reaches for the security key: only the owner's click (tray or card) does.
    if !review && !passive && signable(&app.1.borrow().ask) {
        let a2 = app.clone();
        glib::idle_add_local_once(move || act(&a2, "approve"));
    }
    main.run();
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_deadline_is_distinct_from_the_requested_access_duration() {
        assert_eq!(left_text(779.0), "Expires in 13 min");
        assert_eq!(left_text(0.3), "Expires in 1 s");
        assert_eq!(left_text(0.), "Expired");
    }

    #[test]
    fn the_pin_prompt_names_the_selected_decision() {
        assert_eq!(super::pin_instruction(Some("deny")), "Press Enter to deny this request.");
        assert_eq!(super::pin_instruction(Some("approve")), "Press Enter to approve this request.");
    }

    #[test]
    fn enter_after_switching_with_an_empty_pin_uses_the_latest_decision() {
        for (first, latest) in [("approve", "deny"), ("deny", "approve")] {
            let mut st = State::default();
            assert!(st.begin_decision(first, None));
            st.busy = false; // NeedPin
            assert!(!st.begin_decision(latest, Some("")));
            assert!(!st.busy);
            let enter = st.pin_for.expect("Enter needs an explicit decision");
            assert_eq!(enter, latest);
            assert!(st.begin_decision(enter, Some("entered")));
            assert!(st.busy);
        }
    }

    #[test]
    fn status_without_display_text_still_explains_why_the_card_closed() {
        assert_eq!(super::outcome_label(&serde_json::json!({"state":"applied"})), "Applied");
        assert_eq!(super::outcome_label(&serde_json::json!({"state":"revoked"})), "Withdrawn");
        assert_eq!(super::outcome_label(&serde_json::json!({"state":"expired"})), "Expired");
        assert!(outcome_label(&serde_json::json!({"error":"unavailable"})).contains("Reopen"));
    }

    #[test]
    fn a_changed_key_fingerprint_requires_another_review() {
        let shown = serde_json::json!({"state": "pending", "kind": "elevate", "title": "Trust this phone?",
            "details": [["Key fingerprint", "0000000000000000"]], "challenges": {}});
        let mut fresh = shown.clone();
        fresh["details"][0][1] = "1111111111111111".into();
        assert!(!same_card(&shown, &fresh));
    }

    #[test]
    fn unchanged_text_cannot_switch_the_grant_or_signing_path() {
        let shown = serde_json::json!({"state": "pending", "kind": "elevate", "grant": "test", "challenges": {}});
        for (name, value) in [("grant", serde_json::json!("github-admin")), ("prf", serde_json::json!({}))] {
            let mut fresh = shown.clone();
            fresh[name] = value;
            assert!(!same_card(&shown, &fresh));
        }
    }

    #[test]
    fn fresh_ask_signs_only_when_it_reads_the_same() {
        let shown = serde_json::json!({"state": "pending", "title": "Install", "lead": "a", "challenges": {"approve": "aa"}});
        // a batch joining rebinds the challenges only: sign the fresh ones
        let mut fresh = shown.clone();
        fresh["challenges"]["approve"] = "bb".into();
        assert!(same_card(&shown, &fresh));
        // the batch also changes the text the owner reads: show it again instead of signing
        fresh["lead"] = "a, b".into();
        assert!(!same_card(&shown, &fresh));
        // no longer pending, or no longer allowed here: never signed
        let mut ended = shown.clone();
        ended["state"] = "approved".into();
        assert!(!same_card(&shown, &ended));
        let mut local = shown.clone();
        local["local"] = "Needs the browser.".into();
        assert!(!same_card(&shown, &local));
    }
}
