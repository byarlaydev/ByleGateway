const assert = require("node:assert/strict");

// Exercise confirmations only. Keep the fixture's loopback-only routing for reads.
module.exports = async function checkAppControls(page, appName) {
  let writes = 0;
  const guard = (route) => {
    if (["GET", "HEAD", "OPTIONS"].includes(route.request().method())) return route.fallback();
    writes++;
    return route.abort();
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const url = page.getByLabel(`Webhook URL for ${appName}`, { exact: true });
  const cancel = async (name) => {
    const dialog = page.getByRole("dialog", { name });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(writes, 0, "Cancelling a confirmation must leave the app unchanged");
  };

  await page.route("**/*", guard);
  try {
    const saved = await url.inputValue();
    assert.ok(saved, "Expected a configured fixture webhook");
    await url.press("Enter");
    assert.equal(await page.getByRole("dialog").count(), 0, "Enter on an unchanged URL must do nothing");
    assert.equal(writes, 0, "Enter on an unchanged URL must not rotate the signing secret");

    await button("Rotate signing secret").click();
    await cancel(/rotate/i);
    await url.fill(new URL("/new-webhook", saved).href);
    await url.press("Enter");
    await cancel(/change|replace|update|save/i);
    await url.fill("");
    await url.press("Enter");
    await cancel(/disable|remove/i);
    await url.fill(saved);
    await button("Disable notifications").click();
    await cancel(/disable/i);

    for (const [name, title] of [["Rotate API key", /rotate/i], ["Revoke key", /revoke/i], ["Delete app", /delete/i]]) {
      await button(`More actions for ${appName}`).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
      await cancel(title);
    }
    assert.equal(await url.inputValue(), saved);
  } finally {
    await page.unroute("**/*", guard);
    assert.equal(writes, 0, "The confirmation checks attempted to mutate the app");
  }
};
