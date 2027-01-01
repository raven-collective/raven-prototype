# Why this copy is here

This is the `livekit` crate 0.15.0 from crates.io (Apache-2.0), without its tests and examples.
Raven adds one thing: `SimulateScenario::ForceUdp`, beside the library's own `ForceTcp`. It asks the
server to use UDP for this connection again. Without it a call moved to TCP could not go back.

The change is in `src/rtc_engine/mod.rs` and `src/rtc_engine/rtc_session.rs`. `Cargo.toml` uses this
copy through `[patch.crates-io]`. When you move to a newer `livekit`, copy it here again and repeat the
change, or delete this folder if the library has gained it.
