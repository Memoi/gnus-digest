GNUS DIGEST — PUBLIC MAINNET RELEASE TRACKER
=============================================

Files in this update
--------------------
public/release.html
    New public release-tracker page.
public/site.css
    Appended styles scoped to body.release-page.
public/index.html
public/holders.html
public/liquidity.html
    Added the "Mainnet release" navigation link only.
scripts/release-tracker.mjs
    Deterministic GitHub API collector and curated source-backed status.
scripts/build-digest.mjs
    Runs the tracker during the existing daily build and writes
    public/release-tracker.json. If GitHub fails, the previous snapshot is kept.

No changes were made to the existing Readiness section or its parsing logic.
No workflow file needs changing: the existing Daily GitHub digest workflow
already runs scripts/build-digest.mjs and commits generated public/ files.

Installation
------------
From the root of ~/Projets/gnus-digest, extract this archive:

    tar -xzf ~/Downloads/gnus-digest-release-tracker-update.tar.gz

(or use the actual path where you saved the archive).

Then validate:

    node --check scripts/build-digest.mjs
    node --check scripts/release-tracker.mjs
    git diff --check
    git status --short

After committing/pushing the code, run the existing workflow once manually:
GitHub -> Actions -> Daily GitHub digest -> Run workflow.
That first run creates public/release-tracker.json. Later daily runs refresh it.

Tracker rules
-------------
- GitHub metadata: six public repositories (SuperGenius, GeniusSDK,
  SGProcessingManager, GeniusCognitiveSystem, GeniusNetwork, GeniusWallet).
- Official release gates and GCS app phases are shown with source links.
- GitHub activity is never interpreted as proof that a launch gate is complete.
- Q2 2027 is an independent central estimate, not an official GNUS date.
- The tracker is deterministic and does not call an AI model.
- Existing Digest workflow settings, including its optional LLM behavior,
  have not been changed.

Validation performed in the build environment
----------------------------------------------
- Node syntax checks passed for both .mjs files.
- Inline JavaScript syntax check passed for release.html.
- Mocked GitHub API test passed: 6 repositories, 5 launch gates, 7 GCS phases.
- Confirmed the original Readiness section is byte-identical.
- Confirmed original site.css content is preserved as an exact prefix.
