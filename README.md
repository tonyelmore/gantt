# Gantt

A single-file, offline dependency scheduler: open `gantt.html` in Chrome or Edge, open a plan JSON file, and edit tasks and prerequisites. The schedule, critical path and slack are calculated automatically. Edits are saved straight back to the JSON file.

## Files

| Path | Purpose |
|---|---|
| `gantt.html` | The whole app: markup, styles, embedded Inter font and generated Tailwind CSS. |
| `tests/run.mjs` | Browser test suite (headless Chrome, no npm install). |
| `tools/build-css.mjs` | Regenerates the embedded Tailwind CSS. |

Plan files (`*.json`) are user data and are git-ignored.

## Plan file format

```json
{
  "projectName": "My Plan",
  "startDate": "2026-12-07",
  "holidays": ["2026-12-25"],
  "tasks": [
    { "id": 1, "name": "First task", "team": "internal", "prereqs": [], "duration": 5 },
    { "id": 2, "name": "Second task", "team": "external", "prereqs": [1], "duration": 3, "workstream": "Platform" }
  ]
}
```

- `duration` is in working days. Weekends and `holidays` are skipped.
- `workstream` is optional. It groups tasks in the presentation chart; tasks without one are grouped under "General".

## Development

Run the tests (needs Node 22+ and Chrome; set `CHROME_PATH` to use another Chromium):

```sh
node tests/run.mjs            # all tests
node tests/run.mjs holiday    # tests whose name contains "holiday"
SCREENSHOTS=1 node tests/run.mjs   # also save screenshots to tests/screenshots/
```

After adding or changing Tailwind classes in `gantt.html`, including class names in its JavaScript, regenerate the embedded CSS:

```sh
node tools/build-css.mjs          # rebuild
node tools/build-css.mjs --check  # fail if the embedded CSS is out of date
```

The build runs `npx tailwindcss@3.4.17`. It needs network access the first time; after that, npx serves it from its cache.
