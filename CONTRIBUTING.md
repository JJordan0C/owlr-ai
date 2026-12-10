# Contributing to Owlr AI

A small reproduction, a correction to the setup instructions or a test for
an editor you use can all help. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Where to start

- [Search existing issues](https://github.com/JJordan0C/owlr-ai/issues) for
  the same behavior. If you find a match, add any new steps or environments
  that help reproduce it.
- [Report a bug or suggest a feature](https://github.com/JJordan0C/owlr-ai/issues/new/choose).
  For a larger change, describe the workflow first so others can discuss it.
- For a suspected vulnerability, follow the [security policy](SECURITY.md)
  before posting anything publicly.

Use a small example project you can share. Remove credentials, listener
keys, private paths, prompts and proprietary code from examples and images.

## Make and test a change

See [Build from source](README.md#build-from-source) for prerequisites and
installation. You can run the tests without installing hooks in your account.
Use stable Rust and Node.js 22 to match the release checks.

For the CLI, hooks or listener, run from the repository root:

```sh
cargo test --locked
```

For the VS Code extension, run from the repository root:

```sh
cd vscode
npm ci
npm test
```

If a change crosses the [CLI and editor boundary](README.md#how-the-two-halves-talk),
run both suites and try the affected workflow in a trusted local test
workspace. Record the editor, operating system and CLI and extension versions.
An installed CLI and extension can be on different releases.

## Open a pull request

Keep the change focused. Include a regression test for a bug when possible
and update the relevant instructions if the workflow changes. Edit the Rust
or TypeScript sources directly and leave generated builds and packages out
of the pull request. Describe what changed, how you checked it and any gaps
in testing.
