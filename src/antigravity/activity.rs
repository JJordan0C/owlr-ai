use super::Preview;
use crate::terminal::Agent;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

const FILE_LIMIT: u64 = 256 * 1024;
const HISTORY: usize = 12;
const WATCH_LIFETIME: Duration = Duration::from_secs(300);
// File systems record modification times with a coarse clock. A write in the
// same tick as the snapshot keeps the old time, so recent files are compared
// by content and older ones only when their size or time changes.
const TIMESTAMP_SLACK: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
}

impl Stamp {
    fn of(metadata: &fs::Metadata) -> Self {
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        }
    }

    fn settled(&self) -> bool {
        self.modified
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age > TIMESTAMP_SLACK)
    }
}

struct Watch {
    path: PathBuf,
    old: String,
    stamp: Stamp,
    agent: Agent,
    started: Instant,
}

pub(super) struct Activity {
    root: PathBuf,
    seq: u64,
    history: VecDeque<Arc<Value>>,
    pending: VecDeque<Watch>,
}

impl Activity {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            seq: 0,
            history: VecDeque::with_capacity(HISTORY),
            pending: VecDeque::new(),
        }
    }

    fn text(&self, path: &Path) -> io::Result<(String, Stamp)> {
        let canonical = path.canonicalize()?;
        if !canonical.starts_with(&self.root) {
            return Err(io::Error::other(
                "file is outside the configured workspace or is not a regular file",
            ));
        }
        let mut file = fs::File::open(canonical)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other(
                "file is outside the configured workspace or is not a regular file",
            ));
        }
        if metadata.len() > FILE_LIMIT {
            return Err(io::Error::other(
                "preview supports text files up to 256 KiB",
            ));
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        (&mut file).take(FILE_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > FILE_LIMIT || bytes.contains(&0) {
            return Err(io::Error::other(
                "preview supports text files up to 256 KiB",
            ));
        }
        let mut text = String::from_utf8(bytes).map_err(io::Error::other)?;
        if text.contains('\r') {
            text = text.replace("\r\n", "\n");
        }
        Ok((text, Stamp::of(&metadata)))
    }

    fn push(&mut self, path: &Path, agent: Agent, mut event: Value) {
        self.seq += 1;
        event["seq"] = self.seq.into();
        event["path"] = json!(
            path.strip_prefix(&self.root)
                .expect("validated workspace path")
        );
        event["agent"] = json!(agent);
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(Arc::new(event));
    }

    pub fn accept(&mut self, event: Preview) -> io::Result<()> {
        self.refresh();
        let path = event.path.canonicalize()?;
        let (before, stamp) = self.text(&path)?;
        let kind = if event.editing { "preview" } else { "read" };
        self.push(
            &path,
            event.agent,
            json!({"kind":kind,"text":&before,"lines":event.lines}),
        );
        if event.editing {
            self.pending.retain(|watch| watch.path != path);
            if self.pending.len() == HISTORY {
                self.pending.pop_front();
            }
            self.pending.push_back(Watch {
                path,
                old: before,
                stamp,
                agent: event.agent,
                started: Instant::now(),
            });
        }
        Ok(())
    }

    /// Whether a file is waiting for an edit, so a waiting reader must keep checking.
    pub fn watching(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn refresh(&mut self) {
        for mut watch in std::mem::take(&mut self.pending) {
            if watch.started.elapsed() > WATCH_LIFETIME {
                continue;
            }
            // A metadata query is far cheaper than reading the whole file on every poll.
            let current = fs::metadata(&watch.path).map(|m| Stamp::of(&m));
            let unchanged = current
                .as_ref()
                .is_ok_and(|stamp| *stamp == watch.stamp && stamp.settled());
            if unchanged || current.is_err() {
                self.pending.push_back(watch);
                continue;
            }
            match self.text(&watch.path) {
                Ok((text, _)) if text != watch.old => {
                    self.push(
                        &watch.path,
                        watch.agent,
                        json!({"kind":"edit","before":watch.old,"text":text}),
                    );
                }
                Ok((_, stamp)) => {
                    watch.stamp = stamp;
                    self.pending.push_back(watch);
                }
                Err(_) => self.pending.push_back(watch),
            }
        }
    }

    pub fn next(&mut self, after: u64) -> Option<Arc<Value>> {
        self.refresh();
        self.available(after)
    }

    pub fn available(&self, after: u64) -> Option<Arc<Value>> {
        if after == 0 {
            self.history.back().cloned()
        } else {
            self.history
                .iter()
                .find(|e| e["seq"].as_u64().is_some_and(|seq| seq > after))
                .cloned()
        }
    }
}
