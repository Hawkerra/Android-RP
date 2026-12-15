# Working on ChatForge

ChatForge is an Android roleplay-chat app: plain HTML/CSS/JS in `www/`, wrapped with Capacitor (`android/`). Pushing to `main` builds the APK on GitHub Actions and publishes it as the `latest` release. The user installs it from https://github.com/Hawkerra/Android-RP/releases/download/latest/ChatForge.apk.

## Every change must be recorded in CHANGES.md (the user's standing request)

For every change to the app, in the same commit:

1. **Add a change-log entry** at the top of "Change log" in `CHANGES.md`. Use the heading `### Build #N — YYYY-MM-DD — Short title`, where N is the build the push will produce: the last GitHub Actions run number + 1 (`gh run list --repo Hawkerra/Android-RP --limit 1`). Keep it short and plain:
   - a one-line summary of what changed for the user
   - each file **added** or **changed**, with where the code for the change is: `lines A–B <!--loc:KEY-->` (or `line A <!--loc:KEY-->`). Write `lines ?` and let the script fill in the numbers.
2. **Update "Where things are"** when a feature is added, moved or removed.
3. **Run `node tools/codemap.mjs`** to rewrite every line range (old entries included), then `node tools/codemap.mjs --check`, which must pass.
4. After the build, confirm the build number in the entry matches the new release. If it doesn't, fix the heading. A doc-only commit doesn't trigger a rebuild.

Locations point at code sections, not raw numbers, so they survive edits:
- `path#Section name`: a `// ---------- Section name ----------` header (or `/* … */` in CSS, or a `// ===` banner).
- `path#region:Name`: a block wrapped in `// #region Name` … `// #endregion` (`# #region` in YAML). Use this for features that aren't a whole section.
- `path@text`: the line containing that text.
- `path`: the whole file.

New features should get their own section header or `#region`, so they can be mapped.

## Testing

```bash
node tests/mock-server.mjs &   # serves www/ and a fake AI API on :8765
node tests/core.e2e.cjs        # plus worlds, fit and keyboard .e2e.cjs
```

Android code (Java) only compiles on the GitHub build, so check that the run succeeds after pushing.
