// 使用固定的模型响应，通过真实的计划输入框进入日程确认页。
export async function openPlanDraft(page, title, start) {
  const draft = { title, start, end: start + 3600000, allDay: false, description: "", location: "", attendees: [], note: "" };
  await page.route("**/api/calendar/draft", route => route.fulfill({json: {kind: "event", draft}}), {times: 1});
  const input = page.locator(".plan-input input");
  await input.fill(title);
  await page.locator(".plan-input button[type=submit]").click();
  await page.locator(".cal-times input").first().waitFor();
}
