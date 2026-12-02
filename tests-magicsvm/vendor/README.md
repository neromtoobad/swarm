# Vendored test code

`test-utils/` is MagicBlock's shared Rust test helper crate, copied from
[magicblock-labs/magicblock-engine-examples](https://github.com/magicblock-labs/magicblock-engine-examples)
(`test-utils/rust`, commit 788f335, MIT licence, see `test-utils/LICENSE`). The only change is removing its `[workspace]` line so it builds inside this test workspace.

`../fixtures/ephemeral_oracle.so` and `../fixtures/session-keys.so` are the program builds that
repository ships in `binary-prediction/anchor/tests/fixtures`, used to run the oracle and
session-keys programs inside MagicSVM.
