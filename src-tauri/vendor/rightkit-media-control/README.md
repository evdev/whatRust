# rightkit-media-control attribution

The Windows media session identity and asynchronous command handling approach
in `src/media_interruption/windows.rs` is adapted from
[rightkit-media-control 0.1.3](https://github.com/bogusyogi/rightkit), especially
its `src/win.rs` backend. The upstream crate is dual-licensed MIT OR Apache-2.0.
This project uses it under the MIT license reproduced in `LICENSE-MIT`.

The full crate requires Rust 1.98, newer than whatRust's declared minimum. Its
recording lifecycle also automatically resumes on cancellation, whereas
whatRust leaves players paused when the user turns this feature off or quits.
