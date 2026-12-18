<!--
  What this repository wants to read, and nothing else. Delete what does not
  apply; an empty section is better than a filled-in one that says nothing.
-->

## What changes, and why

<!-- The why is the part nobody can reconstruct later. -->

## Checks

- [ ] `yarn typecheck`
- [ ] `yarn test`
- [ ] `yarn style:ratchet`
- [ ] `yarn measure:release`, after a change to the desktop build or its packaging
- [ ] `./gradlew :core:test :app:assembleDebug :app:lint`, after a change to `apps/android`

## Two questions this repository always asks

- **Does the `.nlgame` package format or the Host API change?** Studio writes the packages and
  exports the API, and [docs/spec](../docs/spec) holds the contract. Say here which Studio change
  goes with this one.
- **Does a save, or a game installed by an earlier version, still open?** Both the desktop and
  Android hosts read them. Say here which hosts you checked.
