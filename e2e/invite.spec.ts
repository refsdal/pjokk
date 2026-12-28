import { asDevice, expect, seedDayMode, test } from "./fixtures";
import { apiSignIn, apiSignup, freshEmail, freshFamily } from "./helpers";

// The closed-alpha join path: admin mints an invite in Settings, the other
// user opens /join/<code> and joins. Two invitee shapes below: one who
// already has an account, and a brand-new one whose account was just
// created via OAuth (issue #26 — OAuth account creation stays open even
// under closed signup; see DECISIONS.md 2026-09-02). Both land the same
// way: the join screen auto-redeems ANY signed-in visitor with a valid
// invite on mount (Join.tsx's `didAuto` effect) — there is no reliable
// window to click "Join family" for either shape, since `busy` flips true,
// and the button's label with it, before a UI click could land.

test("a second caretaker joins via an invite link", async ({ browser, page, request }, testInfo) => {
  await freshFamily(page, request, "inviter");

  await page.goto("/settings/family");
  await page.getByRole("button", { name: "New invite link" }).click();
  const link = await page.getByText(/\/join\//).first().textContent();
  expect(link, "invite link rendered").toBeTruthy();
  const code = link!.trim().split("/join/")[1]?.trim();
  expect(code, `code from ${link}`).toBeTruthy();

  const inviteeEmail = freshEmail("invitee");
  await apiSignup(request, inviteeEmail);

  const ctx = await browser.newContext(asDevice(testInfo, 1));
  await seedDayMode(ctx);
  const invitee = await ctx.newPage();
  await apiSignIn(invitee, inviteeEmail);
  await invitee.goto(`/join/${code}`);
  // No button click: the join screen auto-redeems a signed-in visitor.
  // A brand-new invitee is who the first run exists for (issue #140).
  await expect(invitee).toHaveURL(/\/getting-started/, { timeout: 10_000 });
  await invitee.getByTestId("getting-started-skip").click();
  await expect(invitee).toHaveURL(/\/home/, { timeout: 10_000 });
  await expect(invitee.getByText("Baby inviter").first()).toBeVisible();
  await ctx.close();
});

test("a brand-new invitee auto-redeems on opening the join link", async ({ page, request, browser }, testInfo) => {
  await freshFamily(page, request, "autojoin");
  await page.goto("/settings/family");
  await page.getByRole("button", { name: "New invite link" }).click();
  const link = await page.getByText(/\/join\//).first().textContent();
  const code = link!.trim().split("/join/")[1]?.trim();

  const inviteeEmail = freshEmail("autoinvitee");
  await apiSignup(request, inviteeEmail);
  const ctx = await browser.newContext(asDevice(testInfo, 1));
  await seedDayMode(ctx);
  const invitee = await ctx.newPage();
  await apiSignIn(invitee, inviteeEmail);
  await invitee.goto(`/join/${code}`);
  // No button click: the join screen auto-redeems a signed-in visitor.
  // A brand-new invitee is who the first run exists for (issue #140).
  await expect(invitee).toHaveURL(/\/getting-started/, { timeout: 10_000 });
  await invitee.getByTestId("getting-started-skip").click();
  await expect(invitee).toHaveURL(/\/home/, { timeout: 10_000 });
  await expect(invitee.getByText("Baby autojoin").first()).toBeVisible();
  await ctx.close();
});

// Skip saves "onboarded" while Home, mounting, refetches /api/me. If that GET
// was answered from before the save and lands right behind it, the older
// answer must not win: it sent the invitee back into the tour. The two
// responses are held here so that they always arrive in that order, together.
test("a stale /api/me behind the save does not reopen the first run", async ({ page, request, browser }, testInfo) => {
  await freshFamily(page, request, "stale-me");
  const res = await page.request.post("/api/invites", { data: { role: "member" } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { code } = (await res.json()) as { code: string };

  const inviteeEmail = freshEmail("stale-invitee");
  await apiSignup(request, inviteeEmail);
  const ctx = await browser.newContext(asDevice(testInfo, 1));
  await seedDayMode(ctx);
  await ctx.addInitScript(() => {
    const real = window.fetch.bind(window);
    const w = window as unknown as { armMeRace?: boolean; meRace: string[] };
    w.meRace = [];
    let staleRead = () => {};
    const read = new Promise<void>((resolve) => {
      staleRead = resolve;
    });
    let saveAnswered = () => {};
    const answered = new Promise<void>((resolve) => {
      saveAnswered = resolve;
    });
    let held = false;
    const buffered = async (r: Response) =>
      new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } });
    window.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (!w.armMeRace || new URL(req.url).pathname !== "/api/me") return real(req);
      if (req.method === "PATCH") {
        await read;
        const response = await buffered(await real(req));
        w.meRace.push("save");
        saveAnswered();
        return response;
      }
      if (req.method === "GET" && !held) {
        held = true;
        // By URL, without the query's abort signal: a cancelled request
        // must still be answered here, or the save would wait forever.
        const response = await buffered(await real(req.url));
        staleRead();
        await answered;
        w.meRace.push("stale");
        return response;
      }
      return real(req);
    };
  });

  const invitee = await ctx.newPage();
  await apiSignIn(invitee, inviteeEmail);
  await invitee.goto(`/join/${code}`);
  await expect(invitee).toHaveURL(/\/getting-started/, { timeout: 10_000 });
  // Let the tour's own /api/me finish, so the one held is Home's.
  await invitee.waitForLoadState("networkidle");
  await invitee.evaluate(() => {
    (window as unknown as { armMeRace?: boolean }).armMeRace = true;
  });
  await invitee.getByTestId("getting-started-skip").click();

  await expect
    .poll(() => invitee.evaluate(() => (window as unknown as { meRace: string[] }).meRace), { timeout: 10_000 })
    .toEqual(["save", "stale"]);
  await expect(invitee.getByText("Baby stale-me").first()).toBeVisible({ timeout: 10_000 });
  await expect(invitee).toHaveURL(/\/home/);
  await ctx.close();
});
