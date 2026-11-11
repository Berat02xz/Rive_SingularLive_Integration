# Widget regression tests

All tests, shared fixtures, and the browser/SDK harness are in [widget.test.mjs](widget.test.mjs). The file is organized into seven named suites:

- Fonts, audio, and images
- Controls and property catalog
- Numeric IDs and font styles
- JSON value rules
- JSON and list updates
- Startup and lifecycle
- View Models and property IDs

Run from the repository root with Node.js 22 or 24. No dependencies, credentials, network access, or Singular/RAV connection are needed.

```sh
npm test
npm run test:coverage
```

To investigate a particular feature without splitting the suite into more files:

```sh
node --test --test-name-pattern="startup" tests/widget.test.mjs
node --test --test-name-pattern="italic" tests/widget.test.mjs
```

## Harness and coverage

The shared harness at the top of `widget.test.mjs` executes the actual inline JavaScript from `RiveLink/source/output.html` in a fresh Node VM for every fixture. Widget handlers are not copied or rewritten. Rive accessors, Singular's SDK, the DOM, timers, and fetch/decode boundaries are mocked. Async fixtures control response order with promises; fake timers avoid waiting for real delays.

Tests cover property discovery and IDs, font family/weight/style changes, asset loading, JSON/list updates, dynamic controls and console catalogs, startup, saved artboard/machine selections, renderer changes, and cleanup. The state-machine constructor contract requires `stateMachine` and rejects the deprecated `stateMachines` key. Initial discovery without an explicit machine remains supported.

The coverage command includes only the widget's inline JavaScript and requires at least **90% line, 80% branch, and 90% function coverage**. Compatibility fixtures protect unambiguous field IDs; numeric collision fixtures cover the approved ID changes. Coverage does not prove that every native runtime or browser behavior is supported.

## GitHub Actions

[Widget regression tests](../.github/workflows/widget-tests.yml) runs on every push and pull request, using Ubuntu and Node 24. It runs `npm run test:coverage` and `git diff --check`. The npm scripts explicitly target the consolidated file; no shell wildcard expansion or dependency installation is required. To require the check before merging, enable it in branch protection settings.

## Release checks in Singular/RAV

These tests do not render pixels, execute Rive WASM/state machines/Luau, contact real font services, play audio, or run inside Singular's browser. Before a release affecting those boundaries:

1. Load representative `.riv` files in Singular; check full-page and widget-only reloads with linked data.
2. Switch artboards and state machines; verify the saved selection, active View Model controls, and globals.
3. Exercise nested table data, decimal strings, reorder/delete, empty/repopulate, and internal animation values.
4. Check image fades, View Model fonts (including Montserrat 400/700 normal/italic), and referenced audio with the intended files and URLs.
5. Verify saved overlays and Composition Scripting against the generated field IDs. Existing hash-based links need reconnecting; retired referenced-font controls need View Model Font properties.

The initial-discovery `default-state-machine` warning and Rive's `ScriptProcessorNode` warning are outside the singular-parameter migration and may still appear. Tests must not hide those warnings or change audio/startup behavior just to silence them.

When fixing a bug, add a regression in the relevant section, first reproduce the failure, then verify the fix. Add a native/runtime smoke check when mocks cannot reproduce the behavior.
