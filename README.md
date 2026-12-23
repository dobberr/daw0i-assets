# daw0i-assets — Mantle v2 GitHub relay

Static data relay for the Mantle v2 client. This repository mirrors the public game catalog,
component metadata, artwork, and all game payloads whose total size is **≤ 100 MiB**.
Games larger than 100 MiB are **not** stored here; their payloads live on the VPS relay.

Mirror root URLs (replace `<path>` with any repository-relative path, e.g. `catalog.json`):

- Convenience branch URLs (mutable, moving target):
  - `https://raw.githubusercontent.com/dobberr/daw0i-assets/main/<path>`
  - `https://cdn.jsdelivr.net/gh/dobberr/daw0i-assets@main/<path>`
- Integrity-safe pinned URLs (replace `<commit>` with the release commit SHA):
  - `https://raw.githubusercontent.com/dobberr/daw0i-assets/<commit>/<path>`
  - `https://cdn.jsdelivr.net/gh/dobberr/daw0i-assets@<commit>/<path>`

## Integrity

- Every manifest file/chunk entry carries **both** `size` and `sha256`.
- Hashes are computed at publish time from the exact bytes downloaded from the known-good
  upstream and stored in this repository; upstream-declared hashes are never trusted.
- To enforce integrity, fetch payload bytes through a commit-pinned URL above and compare
  `size`/`sha256` from the manifest. Do **not** attach an integrity claim to the mutable
  `main` branch URL: branch content can change, which invalidates any hash assertion.

## Layout

```
catalog.json                 Game catalog (one entry per game; includes `relay: "github" | "vps"`)
collections.json             Collections metadata (raw upstream /api/collections)
porters.json                 Porters metadata (raw upstream /api/porters)
manifests/<gameId>.json      Relay manifest for each game stored on GitHub (≤ 100 MiB games)
games/<path>                 Game payload files / chunks
assets/<gameId>/icon.webp    Artwork for all games
assets/<gameId>/hero.webp
assets/<gameId>/cover.webp
```

### Catalog

Each catalog item keeps the upstream fields and adds:

- `relay: "github"` — game total size ≤ 100 MiB; payload is in this repository.
- `relay: "vps"` — game total size > 100 MiB; payload lives on the VPS relay.

### Manifests

Manifest path: `manifests/<gameId>.json`. Shape:

```json
{
  "id": "<gameId>",
  "version": "<version>",
  "totalBytes": 12345678,
  "files": [
    { "path": "html/<gameId>/<version>/index.html", "size": 5795, "sha256": "<hex>" },
    {
      "path": "html/<gameId>/<version>/big.pck",
      "size": 45678901,
      "sha256": "<sha256 of the concatenated original file>",
      "chunks": [
        { "path": "html/<gameId>/<version>/big.pck.part000", "size": 20971520, "sha256": "<hex>" },
        { "path": "html/<gameId>/<version>/big.pck.part001", "size": 20971520, "sha256": "<hex>" },
        { "path": "html/<gameId>/<version>/big.pck.part002", "size": 3735861, "sha256": "<hex>" }
      ]
    }
  ]
}
```

- `path` is the key under `games/` (the upstream URL with `/cdn/assets/` stripped).
- Actual payload URL: `games/<path>` (or `games/<chunk.path>` for chunks).
- Files ≤ 20 MiB are stored whole.
- Files > 20 MiB are split into sequential chunks of ≤ 20 MiB named `<path>.part000`, `.part001`, ...
  Concatenate the chunks in order to reconstruct the original file (verify with the entry's `sha256`;
  each chunk also has its own `size` and `sha256`).
- Zero-byte files are stored as empty files (sha256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`).
- `size`/`totalBytes`/hashes describe the exact stored bytes. A handful of upstream HTML objects are
  edge-modified by Cloudflare relative to `/api/download`; payload bytes and manifest sizes follow the
  bytes actually served by the CDN.

### Scope / counts

- Games relayed on GitHub (≤ 100 MiB): 211 of 212
- Payload bytes: 7522620399
- Source files: 13113 (13054 whole, 59 chunked into 145 chunks)
- Known exception: `a55fb5af-e516-4809-aa70-0f0154d637a8` (Rider, 51178421 bytes) is
  withheld because GitHub push protection rejects an AWS key embedded in the upstream
  game data; it can be published once the repository owner approves the unblock.
- Artwork: `assets/<gameId>/{icon,hero,cover}.webp` for all catalog games (404s omitted)
- Games > 100 MiB: stay on the VPS relay; see `catalog.json` entries with `relay: "vps"`.
