//! Les fournisseurs d'agent de better-vibes.
//!
//! Le reste de l'application ne parle qu'à [`session::Provider`] et
//! [`session::Session`], et ne lit que des [`event::Event`]. Qui est derrière
//! — Claude par ACP, Codex par `app-server`, demain Claude par son SDK — ne
//! se voit qu'ici.

pub mod acp;
pub mod catalog;
pub mod clock;
pub mod codex;
pub mod event;
pub mod fsgate;
pub mod rpc;
pub mod session;

pub use event::*;
pub use session::*;
