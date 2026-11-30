import type { RunGh } from "../../src/ci-watch.js";

/** gh with one open PR whose check fails: the CI watch baselines on it. */
export const ciGh: RunGh = async (args) => {
  if (args[0] === "auth") return { stdout: "ok" };
  const check = {
    __typename: "CheckRun",
    name: "unit",
    conclusion: "FAILURE",
    detailsUrl: "https://github.com/acme/api/actions/runs/1",
    databaseId: 1,
  };
  const nodes = [
    {
      number: 7,
      title: "Kill PR",
      url: "https://github.com/acme/api/pull/7",
      isDraft: false,
      repository: { nameWithOwner: "acme/api" },
      commits: {
        nodes: [{ commit: { oid: "abc123", statusCheckRollup: { contexts: { nodes: [check] } } } }],
      },
    },
  ];
  return { stdout: JSON.stringify({ data: { search: { nodes } } }) };
};
