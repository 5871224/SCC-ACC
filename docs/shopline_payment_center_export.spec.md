# SHOPLINE Payment Center Export Spec

## Goal

Create a standalone automation script for SHOPLINE Admin payment center reporting.

This script is separate from the CTBC flow and must not share the same entrypoint.

## Target Flow

1. Open the SHOPLINE admin payment center page.
2. Click the left menu item `報表管理`.
3. Open `已結算餘額收支明細`.
4. Click `匯出`.
5. In the popup, choose date range `最近一週`.
6. Confirm the popup.
7. Return to the admin backend.
8. Click the download center icon on the left side.
9. Click the top-most download item in the download center.

## Suggested Inputs

- `SHOPLINE_PAYMENT_CENTER_URL`
- `SHOPLINE_CHROME_PROFILE_DIR`
- `SHOPLINE_DOWNLOAD_DIR`
- `SHOPLINE_CHROME_CDP_PORT`

Optional:

- `SHOPLINE_DOWNLOAD_PICK_INDEX` for future support if the top-most item is not always the correct one.
- `SHOPLINE_REPORT_TIMEOUT_MS`

## Suggested Outputs

- Downloaded report file saved into the configured download directory.
- Console log describing each major step.
- Clear non-zero exit code on failure.

## Script Responsibilities

- Reuse a dedicated Chrome profile directory for the SHOPLINE session.
- Open the exact payment center URL directly.
- Keep the navigation and click sequence deterministic.
- Wait for the export dialog/modal to appear before selecting `最近一週`.
- Wait for the download center to become visible before clicking the top item.
- Detect and report if the expected menu item, report name, dialog control, or download item is missing.

## Failure Handling

- Fail fast if the payment center URL is not reachable.
- Fail fast if the left menu item `報表管理` cannot be found.
- Fail fast if `已結算餘額收支明細` is missing.
- Fail fast if the export popup does not offer `最近一週`.
- Fail fast if the download center cannot be opened.
- Fail fast if the first download item is not clickable.

## Implementation Notes

- Keep this flow in a new standalone file.
- Do not merge it into `src/index.js`.
- Do not couple it to CTBC environment variables.
- Prefer direct DOM/text locators for the known labels above.
- If the site layout changes, the script should surface the missing step instead of guessing.

