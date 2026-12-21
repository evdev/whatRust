//! Bounded waits for helper processes that must not block the application.

use std::io;
use std::process::{Child, ExitStatus};
use std::time::{Duration, Instant};

pub(crate) fn wait_bounded(child: &mut Child, timeout: Duration) -> io::Result<ExitStatus> {
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(
                    Duration::from_millis(20).min(timeout.saturating_sub(started.elapsed())),
                );
            }
            result => {
                let error = match result {
                    Ok(None) => io::Error::new(io::ErrorKind::TimedOut, "helper timed out"),
                    Err(error) => error,
                    Ok(Some(_)) => unreachable!(),
                };
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    #[ignore = "subprocess used by the bounded-wait test"]
    fn wait_test_child() {
        if std::env::var_os("WHATRUST_WAIT_TEST_CHILD").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[test]
    fn wait_stops_and_reaps_a_stalled_helper() {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process_wait::tests::wait_test_child",
                "--ignored",
            ])
            .env("WHATRUST_WAIT_TEST_CHILD", "1")
            .spawn()
            .unwrap();
        let error = wait_bounded(&mut child, Duration::from_millis(100)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn wait_returns_the_exit_status_for_a_finished_helper() {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process_wait::tests::wait_test_child",
                "--ignored",
            ])
            .spawn()
            .unwrap();
        assert!(wait_bounded(&mut child, Duration::from_secs(5))
            .unwrap()
            .success());
    }
}
