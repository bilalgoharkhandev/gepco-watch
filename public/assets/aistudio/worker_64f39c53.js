// Change OWNER/REPO to your GitHub username and repository name.
export default {
  async scheduled(event, env) {
    const res = await fetch(
      "https://api.github.com/repos/OWNER/REPO/actions/workflows/watch.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "gepco-timer",
        },
        body: JSON.stringify({ ref: "main" }),
      }
    );
    if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  },
};
