// dori-superagent's half of scripts/check-workflow-runners.ts: which secrets are keys, and every reasoned exception.
// Upstream runs compute on InstaBox behind a same-repository check. This fork (sbkim/dori-superagent) has no InstaBox
// runners registered, so its compute jobs stay on GitHub-hosted labels, each with its reason below.
import type { RunnerPolicy } from "./check-workflow-runners.ts";

export const POLICY: RunnerPolicy = {
  public: true,
  keySecrets: [],
  plainSecrets: {},
  keyWriteScopes: [],
  keyJobsOffHosted: {},
  hostedJobs: {
    "ci.yml#check":
      "sbkim fork: no InstaBox runners are registered for this repository, so compute stays GitHub-hosted",
    "ci.yml#test-macos":
      "sbkim fork: no InstaBox runners are registered for this repository, so compute stays GitHub-hosted",
    "ci.yml#e2e-herdr":
      "sbkim fork: no InstaBox runners are registered for this repository, so compute stays GitHub-hosted",
    "ci.yml#e2e-hc":
      "sbkim fork: no InstaBox runners are registered for this repository, so compute stays GitHub-hosted",
    "cla-request.yml#request":
      "runs from every PR, forks included, with no permissions, no secrets and no checkout; one echo step whose completion starts cla.yml",
    "cla.yml#cla":
      "CLA bookkeeping for fork PRs (workflow_run, issue_comment) with the repository's own token; github-script only, it never checks out PR code",
  },
};
