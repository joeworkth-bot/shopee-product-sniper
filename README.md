# Shopee Product Sniper V2

A Windows-first reference implementation for a local product discovery and affiliate content workflow. It includes a TypeScript/Fastify runtime, SQLite storage, a React/Vite workspace, Shopee storefront collection tools, product scoring, and a Meta AI content workflow.

This repository is an example codebase. It is not affiliated with Shopee or Meta. Third-party websites and services may change; review their terms and use the application with human oversight.

## Requirements

- Windows 10/11
- Node.js 24
- Python 3.11+ for the optional content worker
- Chrome for the local browser workflows

## Start with the source

```powershell
npm ci
npm run typecheck
npm run ui:typecheck
```

See `package.json` for the available development and build scripts. Runtime workflows may require local browser, Android/ADB, Appium, and Meta AI setup; this source snapshot does not include user data, local configuration, browser profiles, credentials, or generated output.

Copy `config.example.json` to `config.local.json` and fill in values on your own machine. Keep local settings and tokens out of version control.

## Project layout

- `src/` — runtime, collector, scoring, storage, and API code
- `ui/` — React workspace
- `scripts/` — Windows helpers and Python content workers
- `experiments/collector-extension/` — browser extension source
- `tests/` — automated test source

