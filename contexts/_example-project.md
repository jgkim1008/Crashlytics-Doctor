# <Your app> — repo structure (template)

Copy this to `contexts/<project>.md`, reference it from `projects.yaml`, and
fill it with whatever helps an agent locate code fast in YOUR repo. This is
domain knowledge for the diagnosis agent, not documentation — per-project
context files are gitignored (only `_`-prefixed shared files are committed).

## Architecture

- Project layout: modular (Tuist/SPM/Gradle modules)? monolith? Where do
  features live, and how do you find the module for a given screen/flow?
- App architecture: TCA / MVVM / VIPER / …? Where does logic live vs UI, so a
  crash in "feature logic" vs "the view" points at the right file kind.
- Anything unusual in networking, persistence, or concurrency that crashes
  tend to cluster around.

## Where to look first, by symptom

- Force-unwrap crash in screen X → which directory/module.
- Crash in flow Y (upload, checkout, …) → the code path to start from.
- Memory / image crashes → where image handling lives.

## Notes

- CI system, minimum OS, localization — anything that keeps suggested fixes
  realistic for this repo.
