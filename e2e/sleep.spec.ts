import { expect, test } from "./fixtures";
import { freshFamily } from "./helpers";

test("starts a sleep session, sees the banner, wakes", async ({ page, request }) => {
  await freshFamily(page, request, "sleep");

  await page.getByRole("button", { name: "Sleep", exact: true }).click();
  // A nap whatever the clock: the sheet defaults the type from the
  // night-mode schedule (#43), and a night sleep is not one of today's naps.
  await page.getByRole("button", { name: "Nap", exact: true }).click();
  // Starting a session is "Start sleep"; "Save" belongs to the edit sheet.
  await page.getByRole("button", { name: "Start sleep" }).click();

  // The active-session banner takes over Home.
  await expect(page.getByText("Sleeping").first()).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Wake" }).click();

  await expect(page.getByText("Sleeping")).toHaveCount(0, { timeout: 10_000 });
  // Awake now: the card reads the wake window as a duration, not "N ago",
  // and counts the session that just ended among today's naps.
  await expect(page.getByText("Awake", { exact: true })).toBeVisible();
  await expect(page.getByText("under a minute")).toBeVisible();
  await expect(page.getByText(/^1 nap · /)).toBeVisible();
});

test("tapping the sleep banner opens the edit sheet for the running session", async ({
  page,
  request,
}) => {
  await freshFamily(page, request, "sleep-edit");

  await page.getByRole("button", { name: "Sleep", exact: true }).click();
  await page.getByRole("button", { name: "Start sleep" }).click();
  await expect(page.getByText("Sleeping").first()).toBeVisible({ timeout: 10_000 });

  // The banner body is its own control, next to Wake — the same edit sheet
  // a timeline row opens, for fixing a start time logged late.
  await page.getByRole("button", { name: "Edit sleep" }).click();
  await expect(page.getByRole("heading", { name: "Edit sleep" })).toBeVisible();
  // A running session has no end time to edit; the sheet says so.
  await expect(page.getByText("Still sleeping")).toBeVisible();
  // The start time is a folded row: its chips appear only on a tap, so the
  // sheet fits a phone with Save in reach (there is no Woke up row yet).
  const fellAsleep = page.getByRole("button", { name: /^Fell asleep/ });
  await expect(fellAsleep).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Pick time" })).toHaveCount(0);
  await fellAsleep.click();
  await expect(fellAsleep).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "15 m ago" }).click();
  await expect(fellAsleep).toContainText(/^Fell asleep\s*Today \d\d:\d\d$/);
  await expect(page.getByRole("button", { name: /^Woke up/ })).toHaveCount(0);
  await page.getByPlaceholder("Note (optional)").fill("nap after lunch");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  // Saving edits the session rather than starting a second one: the banner
  // is still there, and Wake still ends it.
  await expect(page.getByRole("heading", { name: "Edit sleep" })).toHaveCount(0);
  await expect(page.getByText("Sleeping").first()).toBeVisible();
  await page.getByRole("button", { name: "Wake" }).click();
  await expect(page.getByText("Sleeping")).toHaveCount(0, { timeout: 10_000 });

  // The note landed on the one and only sleep entry: the timeline row (notes
  // render there as an icon, not text) opens the same sheet with it filled.
  await page.goto("/timeline");
  // The row, not the "Sleep" filter chip: the row's name carries its detail.
  // The sheet defaults the session's type from the clock (#43), so the row
  // is "Nap · …" by day and "Night sleep · …" inside the night window.
  await page.getByRole("button", { name: /^(Nap|Night sleep) · / }).first().click();
  await expect(page.getByRole("heading", { name: "Edit sleep" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByPlaceholder("Note (optional)")).toHaveValue("nap after lunch");
});

async function firstBabyId(page: import("@playwright/test").Page): Promise<string> {
  const babies = await (await page.request.get("/api/babies")).json();
  return babies[0].id as string;
}

async function logSleep(
  page: import("@playwright/test").Page,
  babyId: string,
  endMinutesAgo: number,
  type: "nap" | "night",
) {
  const end = new Date(Date.now() - endMinutesAgo * 60_000);
  const start = new Date(end.getTime() - 60 * 60_000);
  const res = await page.request.post("/api/sleep", {
    data: { babyId, startTime: start.toISOString(), endTime: end.toISOString(), type },
  });
  expect(res.status(), await res.text()).toBe(201);
}

test("Resume on the awake card reopens a sleep ended by mistake, as one session", async ({
  page,
  request,
}) => {
  await freshFamily(page, request, "sleep-resume");

  await page.getByRole("button", { name: "Sleep", exact: true }).click();
  await page.getByRole("button", { name: "Start sleep" }).click();
  await expect(page.getByText("Sleeping").first()).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Wake" }).click();
  await expect(page.getByText("Awake", { exact: true })).toBeVisible({ timeout: 10_000 });

  // Straight after a wake the awake card offers Resume.
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByText("Sleeping").first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toHaveCount(0);

  // One session, not two: Resume cleared the end time of the same row.
  const babyId = await firstBabyId(page);
  await expect
    .poll(async () => {
      const sleeps = await (await page.request.get(`/api/sleep?babyId=${babyId}`)).json();
      return sleeps.map((s: { endTime: string | null }) => s.endTime);
    })
    .toEqual([null]);
});

test("past the window, only the newest sleep's edit sheet offers Resume", async ({
  page,
  request,
}) => {
  await freshFamily(page, request, "sleep-resume-edit");
  const babyId = await firstBabyId(page);
  await logSleep(page, babyId, 120, "nap");
  await page.reload();

  // Two hours on, the awake card no longer offers it...
  await expect(page.getByText("Awake", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toHaveCount(0);

  // ...but the edit sheet of the newest sleep does.
  await page.goto("/timeline");
  await page.getByRole("button", { name: /^Nap · / }).first().click();
  await expect(page.getByRole("heading", { name: "Edit sleep" })).toBeVisible({
    timeout: 10_000,
  });
  // Both times folded, the hour-long sleep read out beneath them, and
  // Resume a text action on that line rather than a button block.
  await expect(page.getByRole("button", { name: /^Woke up/ })).toBeVisible();
  await expect(page.getByText("1:00", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resume sleep" }).click();
  await expect(page.getByRole("heading", { name: "Edit sleep" })).toHaveCount(0);

  // Back to Home through the tab bar, as a parent would. Not page.goto: a
  // full reload tens of milliseconds after the mutation restores the
  // IndexedDB snapshot the persister has not yet rewritten, which is about
  // the persister's throttle, not about Resume.
  await page.getByRole("link", { name: "Home" }).click();
  await expect(page.getByText("Sleeping").first()).toBeVisible({ timeout: 10_000 });
});

test("in night mode, the Sleep row splits into Resume and Sleep after a wake", async ({
  page,
  request,
  context,
}) => {
  await freshFamily(page, request, "sleep-resume-night");
  const babyId = await firstBabyId(page);
  await logSleep(page, babyId, 5, "night");
  // Added after the fixture's day-mode seed, so it runs later and wins.
  await context.addInitScript(() => {
    try {
      localStorage.setItem("pjokk.night.mode", "on");
    } catch {
      // storage unavailable
    }
  });
  await page.reload();

  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("button", { name: "Sleep", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByRole("button", { name: "Wake" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toHaveCount(0);
});

test("the awake card counts naps only and adds last night; the timeline gives the night its own part", async ({
  page,
  request,
}) => {
  await freshFamily(page, request, "sleep-naps");
  const babyId = await firstBabyId(page);
  // An hour-long night that ended three hours ago, then an hour-long nap
  // that ended two minutes ago (so it is today's unless run in the first two
  // minutes after midnight).
  await logSleep(page, babyId, 180, "night");
  await logSleep(page, babyId, 2, "nap");
  await page.reload();

  // The night is last night's hour, not one of today's naps.
  // Just after midnight only the nap's minutes since then are today's, and
  // under an hour reads "51 min" rather than "1:00".
  await expect(page.getByText(/^1 nap · (\d+:\d\d|\d+ min) today · night 1:00$/)).toBeVisible({
    timeout: 10_000,
  });

  await page.goto("/timeline");
  await expect(page.getByText(/\b1 night\b/)).toBeVisible({ timeout: 10_000 });
});

// Last night's longest stretch on Home (DECISIONS 2026-09-11): a broken
// night adds it to the awake card's single sub-line, which must still fit.
test("a broken night adds its longest stretch to the awake card, on one line", async ({
  page,
  request,
}) => {
  await freshFamily(page, request, "sleep-longest");
  const babyId = await firstBabyId(page);
  // Anchored on the most recent 06:30, so both sessions fall in one
  // noon-to-noon night whatever the time of day: 19:30–02:00, a waking,
  // then 02:30–06:30.
  const wake = new Date();
  wake.setHours(6, 30, 0, 0);
  if (wake.getTime() > Date.now()) wake.setDate(wake.getDate() - 1);
  const before = (hours: number) => new Date(wake.getTime() - hours * 3600_000).toISOString();
  for (const [startTime, endTime] of [
    [before(11), before(4.5)],
    [before(4), before(0)],
  ]) {
    const res = await page.request.post("/api/sleep", {
      data: { babyId, startTime, endTime, type: "night" },
    });
    expect(res.status(), await res.text()).toBe(201);
  }
  await page.reload();

  const sub = page.getByText(/· night 10:30 · longest 6:30$/);
  await expect(sub).toBeVisible({ timeout: 10_000 });
  // The sub-line truncates: the longest part must fit a phone, not be cut.
  expect(await sub.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
