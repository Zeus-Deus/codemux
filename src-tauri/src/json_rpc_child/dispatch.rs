use std::{io, task::Poll};
pub type WritePoll = Poll<io::Result<usize>>;
pub trait DispatchGuard: Send + Sync + std::fmt::Debug {
    fn register(&self, _waker: &std::task::Waker) {}
    fn poll_first(&self, write: &mut dyn FnMut() -> WritePoll) -> Result<WritePoll, String>;
    fn accepted(&self) -> Result<(), String> {
        Ok(())
    }
}
