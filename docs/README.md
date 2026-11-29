# Documentation

[Build, verify, sign, and prepare the Android app for distribution](android.md).
[Activate complete Android directory generations](adr/activate-complete-android-directory-generations.md).

[Keep current and preceding dataset archives](adr/keep-current-and-preceding-dataset-archives.md).

- [Run locally and understand environment boundaries](deployment.md).
- [Download and verify the open data files](api.md).
- [Review the Figma design and interface rules](design.md).
- [Inspect retained data and provenance](data-sources.md).
- [Run verification and understand its limits](verification.md).
- [Build and verify the native iPhone app](ios.md).
- [Review physical-device verification boundaries](ios-device-verification.md).
- [Maintain the shared Figma icon library](icons.md).
- [Prepare the native App Store distribution](ios-store-distribution.md).
- [Read the native Cloudflare architecture decision](adr/native-cloudflare-typescript-services.md).
- [Serve the directory JSON to the site only](adr/serve-directory-json-to-the-site-only.md).
- [Declare dataset file formats instead of API versions](adr/declare-dataset-file-formats-instead-of-api-versions.md).
- [Review the superseded server-rendered API reference decision](adr/server-rendered-api-reference.md).
- [Review the superseded interactive API reference decision](adr/openapi-driven-interactive-reference.md).
- [Verify release candidates in place before approval](adr/verify-release-candidates-in-place-before-approval.md).
- [Recover complete Worker and dataset publications](adr/recover-complete-worker-and-dataset-publications.md).
- [Keep release records in a conditionally written control bucket](adr/keep-release-records-in-a-conditionally-written-control-bucket.md).
- [Verify each D1 database once before a Worker binds it](adr/verify-each-database-once-before-a-worker-binds-it.md).
- [Identify each D1 database by its dataset and import transformation](adr/identify-each-d1-database-by-its-dataset-and-import-transformation.md).
- [Import the national dataset for iOS extensions](adr/import-the-national-dataset-for-ios-extensions.md).
- [Search the saved directory on the device](adr/search-the-saved-directory-on-the-device.md).
- [Publish a name-ordered search index for the website](adr/publish-a-name-ordered-search-index-for-the-website.md).
- [Search in the browser once the index loads](adr/search-in-the-browser-once-the-index-loads.md).
- [Publish target-ordered deltas between directory archives](adr/publish-target-ordered-deltas-between-directory-archives.md).
- [Count the first download down toward a deadline that only moves earlier](adr/count-the-first-download-down-toward-a-deadline-that-only-moves-earlier.md).
- [Start from a bundled directory archive and catch up through deltas](adr/start-from-a-bundled-directory-archive-and-catch-up-through-deltas.md).
- [Number TestFlight builds from the workflow run and upload them with altool](adr/number-testflight-builds-from-the-workflow-run.md).
- [Run only the fast gate on pull requests and verify at the release gate](adr/run-only-the-fast-gate-on-pull-requests-and-verify-at-the-release-gate.md).
- [Match every search word in the name, region, or category](adr/match-every-search-word-in-the-name-region-or-category.md).
