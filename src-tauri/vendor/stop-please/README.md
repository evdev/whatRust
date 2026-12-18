# Stop Please helper

The Objective-C and Perl files in this directory are adapted from
[Stop Please](https://github.com/chengandre/stop-please), commit
`919fbee262b40586c3675f5bcfcb6a3c21e437ad`. They are distributed under the
MIT license in `LICENSE` in this directory.

The Objective-C helper also checks active Core Audio output processes using an
approach adapted from SmartPause; its attribution and license are in
`../smartpause/`.

The helper accesses macOS's private MediaRemote interface. Its protocol and
availability depend on macOS internals. The Rust client must treat failed or
ambiguous requests as unavailable and must exclude whatRust's own sessions.
