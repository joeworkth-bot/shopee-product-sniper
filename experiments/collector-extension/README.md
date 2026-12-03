# Automatic Collector extension

Build from the V2 repository root:

```powershell
npm run collector-extension:build
```

The unpacked package is written to `dist/collector-extension`. P05 originally validated synthetic fixtures; later frozen-cohort G1 evidence is recorded in [P03](../../docs/reports/V2-03-P03.md). Current live scope/ownership comes from [the master registry](../../PROJECT_PLAN.md#packet-registry), not these build instructions. Do not rebuild or reload a candidate during an active run.

The extension keeps one extension-owned tab, polls only `http://127.0.0.1:17643`, and accepts jobs signed by the paired local Host. It does not read cookies, browser history, downloads, or arbitrary tabs. Captures contain sanitized Shopee paths and DOM/React evidence; query strings and hidden sales fields are omitted.

In the managed runtime, scheduled/manual scans and store onboarding first wait for the paired Extension. If it is absent, the runtime validates the prepared Profile 2 mapping, starts that original Chrome profile once with no readiness blank tab, and waits for a fresh matching signed handshake. It does not create or copy a profile, repair an Extension installation, or retry a build/permission/session failure. An unprepared standalone development runtime still needs its browser setup completed manually.

If the profile has no normal window, the Extension creates a scan window with the requested shop as its initial tab. With an existing normal window it opens one separate controlled tab there. On successful scan completion the Host requests closure of only that tab; its window disappears naturally if it was the last tab. Existing user tabs remain open. CAPTCHA, login, incomplete or unknown outcomes retain the scan page for manual action. Chrome may keep a background process according to its settings; the runtime never kills a whole Chrome process or closes all profile windows.

Current operation follows the canonical Collector rules in [PROJECT_PLAN.md](../../PROJECT_PLAN.md) and the current mission: normalize store URLs to query-only `?page=0&sortBy=ctime&tab=0`, then verify the canonical route, one non-recommendation listing root, Latest, page index and product/shop identity before reading within the allowance. Active navigation-tab styling is diagnostic only. Never use `#product_list`, click All Products or Latest, reload, or retry navigation to repair an unready page. Pagination uses the listing controls; CAPTCHA/access stops for manual action. Rebuild/Reload and a matching signed build handshake are required before a separately scoped live acceptance attempt; local fixture success does not pass G1.
