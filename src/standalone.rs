use crate::terminal::Agent;
use std::{io, net::TcpStream, path::Path};

#[cfg(not(windows))]
pub fn connect(_: &Path, _: Agent, _: Option<&str>, _: &str) -> io::Result<TcpStream> {
    Err(io::Error::other("standalone tabs require Windows Terminal"))
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{connect, done, host, shell, wait};
