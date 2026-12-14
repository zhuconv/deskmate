//! The service's shared state: where things are, the connections it keeps, and the caches its
//! readers share between requests.

use crate::daemon::{CursorFeed, PersonLink};
use crate::driver::{Driver, Starter};
use crate::front::Front;
use crate::json::{Key, Map, Value};
use crate::readers::Transcript;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

pub const RECENT: f64 = 3.0 * 3600.0; // agents idle longer than this are not listed
pub const KEEP_ENDED: f64 = 10.0 * 60.0; // finished runs stay listed this long, so their last reply can be read
pub const IDLE_EXIT: f64 = 15.0 * 60.0; // quit after this long without a request
pub const FIRST_ITEMS: usize = 300; // a fresh page gets at most this many conversation items
pub const CHAT_WAIT: f64 = 8.0; // a chat request is held this long for new items
pub const APP_QUIET: f64 = 30.0; // the app's holds are let go after this long without a request

/// The daemons whose cursor feed and takeover methods the service uses: our driver's, whose folders
/// are named deskmate-driver.
pub const FEED_NAMESPACES: [&str; 1] = ["deskmate-driver"];

/// Our driver (the fork's libs/cua-driver/deskmate/install.sh puts it in `home`, as Deskmate.app),
/// for the service's own reads (list_windows), Watch's bring_to_front and the tap.
pub fn driver(home: &str) -> String {
    format!("{}/.deskmate-driver/Deskmate.app/Contents/MacOS/deskmate", home.trim_end_matches('/'))
}

/// A lock that a panicking request can't poison for everyone else.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Paths {
    pub cache: String,
    pub state_dir: String,
    /// Where the Deskmate app runs the agents it starts (src/acp/agents.ts workDir).
    pub app_agents_dir: String,
    /// Claude Code's project folder for that working directory.
    pub app_transcripts: String,
    pub claude_projects: String,
    pub claude_sessions: String,
    pub codex_sessions: String,
    /// agy's step transcripts, one folder per conversation.
    pub agy_brain: String,
}

impl Paths {
    pub fn new(home: &str) -> Paths {
        let cache = format!("{}/Library/Caches/deskmate", home);
        let app_agents_dir = format!("{}/Library/Application Support/io.github.zhuconv.deskmate/agents", home);
        Paths {
            state_dir: format!("{}/agents", cache),
            cache,
            app_transcripts: format!("{}/.claude/projects/{}", home, crate::util::dashed(&app_agents_dir)),
            app_agents_dir,
            claude_projects: format!("{}/.claude/projects", home),
            claude_sessions: format!("{}/.claude/sessions", home),
            codex_sessions: format!("{}/.codex/sessions", home),
            agy_brain: format!("{}/.gemini/antigravity-cli/brain", home),
        }
    }
}

/// An agent's actions as kept for a conversation the service can't read.
#[derive(Default)]
pub struct ActionLog {
    pub items: Vec<Map>,
    pub seen: Vec<(Key, Key, Key)>,
}

#[derive(Default)]
pub struct Caches {
    pub recent: Mutex<(f64, Vec<String>)>,
    pub titles: Mutex<HashMap<String, (u64, Value)>>,
    pub last_driver_call: Mutex<HashMap<String, (u64, Option<Map>)>>,
    pub rollouts: Mutex<HashMap<(Key, Key), (f64, Option<String>)>>,
    pub started: Mutex<HashMap<Key, (Option<f64>, f64)>>,
    pub agy_paths: Mutex<HashMap<u64, (f64, Option<String>)>>,
    pub agents: Mutex<(f64, Arc<Vec<Map>>)>,
    pub transcripts: Mutex<HashMap<String, Arc<Mutex<Transcript>>>>,
    pub action_logs: Mutex<HashMap<Key, ActionLog>>,
    pub window_pids: Mutex<(f64, HashMap<Key, Value>)>,
    pub main_windows: Mutex<HashMap<Key, (f64, Value)>>,
}

pub struct Config {
    pub home: String,
    pub port: u16,
    pub token: String,
    pub namespaces: Vec<String>,
    pub driver: Starter,
    /// Leave finished runs' state files in place instead of deleting them ten minutes after they end
    /// (DESKMATE_KEEP_ENDED, for runs against someone's real data that must not change it).
    pub keep_ended: bool,
}

pub struct App {
    pub home: String,
    pub port: u16,
    pub token: String,
    pub paths: Paths,
    pub feeds: Vec<Arc<CursorFeed>>,
    /// The person's connection that acts (control, watch, return-window, agent-done), per namespace.
    pub links: Vec<PersonLink>,
    /// The person's connection that looks (held windows, agent windows), per namespace.
    pub looks: Vec<PersonLink>,
    pub driver: Driver,
    pub front: Front,
    pub keep_ended: bool,
    pub last_request: Mutex<f64>,
    /// App tasks' windows the person took over through the app (control without ns).
    pub app_holds: Mutex<Vec<(i64, i64)>>,
    pub caches: Caches,
}

impl App {
    pub fn new(c: Config) -> App {
        let home = c.home;
        App {
            paths: Paths::new(&home),
            feeds: c.namespaces.iter().map(|ns| Arc::new(CursorFeed::new(&home, ns))).collect(),
            links: c.namespaces.iter().map(|ns| PersonLink::new(&home, ns)).collect(),
            looks: c.namespaces.iter().map(|ns| PersonLink::new(&home, ns)).collect(),
            driver: Driver::new(c.driver),
            front: Front::default(),
            keep_ended: c.keep_ended,
            last_request: Mutex::new(crate::util::now()),
            app_holds: Mutex::new(Vec::new()),
            caches: Caches::default(),
            port: c.port,
            token: c.token,
            home,
        }
    }

    pub fn link(&self, ns: &str) -> Option<&PersonLink> {
        self.links.iter().find(|l| l.ns == ns)
    }

    pub fn look(&self, ns: &str) -> Option<&PersonLink> {
        self.looks.iter().find(|l| l.ns == ns)
    }

    pub fn touch(&self) {
        *lock(&self.last_request) = crate::util::now();
    }

    pub fn idle_for(&self) -> f64 {
        crate::util::now() - *lock(&self.last_request)
    }
}
