//! Les fournisseurs d'agent de better-vibes.
//!
//! Le reste de l'application ne parle qu'à [`session::Provider`] et
//! [`session::Session`], et ne lit que des [`event::Event`]. Qui est derrière
//! — Claude par son SDK (`sidecar/claude.mjs`), Codex par `app-server` — ne
//! se voit qu'ici.

pub mod catalog;
pub mod claude;
pub mod clock;
pub mod codex;
pub mod engine;
pub mod event;
pub mod fsgate;
pub mod history;
pub mod oneshot;
pub mod rpc;
#[cfg(feature = "testkit")]
pub mod scrub;
pub mod session;
#[cfg(feature = "testkit")]
pub mod testkit;

pub use event::*;
pub use session::*;
