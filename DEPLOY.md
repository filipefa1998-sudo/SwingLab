# SwingLab — deploy notes

## 1. GitHub Pages (the app)
Upload these to the root of your repo, replacing the old `index.html`:

```
index.html
manifest.webmanifest
icons/            (all files)
```
`worker.js`, `wrangler.toml`, `firestore.rules` and this file can live in the repo too. They don't affect the site.

On a phone, open the site → Share → **Add to Home Screen** (iPhone) or ⋮ → **Install app** (Android/Chrome).

## 2. Firestore rules (one time, required)
Swings now live under `users/{uid}/hitters/{hid}/swings` and `/replays`.
Firebase console → Firestore Database → **Rules** → paste `firestore.rules` → **Publish**.
(Old swings in `users/{uid}/swings` are moved automatically the first time the new version loads.)

## 3. Cloudflare Worker (AI coaching)
Dashboard → Workers & Pages → your Worker → **Edit code** → replace everything with `worker.js` → **Deploy**.

Then Settings → **Variables and Secrets**:

| Name | Type | Value |
|---|---|---|
| `ANTHROPIC_API_KEY` | Secret | your Claude API key |
| `FIREBASE_PROJECT_ID` | Text | `swinglab-15a28` |
| `ALLOWED_ORIGINS` | Text | `https://YOUR-GITHUB-USERNAME.github.io` (no trailing slash or repo path) |
| `DAILY_LIMIT` | Text (optional) | `25` |
| `MODEL` | Text (optional) | defaults to `claude-sonnet-5-5` |

Optional daily cap: Storage & Databases → KV → create a namespace → Worker → Settings → Bindings → add **KV namespace** with variable name `RATE`.

In SwingLab tap **AI** (top right of the hitter bar) → paste the Worker URL → Save.

### Troubleshooting (message shown under the AI button)
- *sign-in token rejected* → `FIREBASE_PROJECT_ID` missing or wrong
- *this site isn't in the Worker's ALLOWED_ORIGINS* → origin must match the address bar exactly, e.g. `https://filipe.github.io`
- *daily AI limit reached* → raise `DAILY_LIMIT` or wait until tomorrow (UTC)
- *Claude API error 401* → `ANTHROPIC_API_KEY` is wrong
