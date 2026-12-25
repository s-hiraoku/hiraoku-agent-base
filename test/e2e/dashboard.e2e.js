import { startHost } from "../../src/host/start.ts";
import { fixture } from "../host-service-fixtures.js";
import { expect, test } from "./fixtures.js";

const rows = (page) =>
  page.getByRole("table", { name: "アドレスと診断" }).locator("tbody tr");
const deliveries = (page) => page.locator("#delivery-items > li");

test("閲覧だけの起動では、登録一覧を絞り込めて、送受信の欄は出ない", async ({
  page,
  hab,
  open,
}) => {
  await open(hab.configPath);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "メッセージ" })).toBeHidden();

  await page.getByLabel("アドレスで検索").fill("RECIPIENT");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(hab.recipient);
  await expect(rows(page)).toContainText("有効");

  await page.getByLabel("登録状態").selectOption("停止");
  await expect(rows(page)).toHaveCount(0);
  await expect(
    page.getByText("条件に一致するアドレスはありません。"),
  ).toBeVisible();
});

test("アドレスを選ぶと、4 項目の診断が出る", async ({ page, hab, open }) => {
  await open(hab.configPath);
  await page.getByRole("button", { name: hab.recipient, exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: hab.recipient + " の診断",
  });
  await expect(dialog.getByRole("heading", { level: 3 })).toHaveText([
    "登録の診断",
    "受け取り方",
    "受信箱",
    "会話",
  ]);
  await expect(dialog).toContainText("登録と接続の承認を確認しました。");
  await dialog.getByRole("button", { name: "閉じる" }).click();
  await expect(dialog).toBeHidden();
});

test("登録がなければ、ないと分かる", async ({ page, cleanup, open }) => {
  const { configPath } = await fixture(cleanup);
  // The first start creates the empty registry.
  await (await startHost(configPath)).close();
  await open(configPath);
  await expect(
    page.getByText("登録されたアドレスはありません。"),
  ).toBeVisible();
});

test("製品を選ぶと、その製品の設定手順へのリンクが出る", async ({
  page,
  hab,
  open,
}) => {
  await open(hab.configPath);
  await page.getByRole("button", { name: "エージェントをつなぐ" }).click();
  const dialog = page.getByRole("dialog", { name: "エージェントをつなぐ" });
  const guide = dialog.getByRole("link", { name: "製品の設定手順を開く" });
  await expect(guide).toBeHidden();
  await dialog.getByLabel("製品").selectOption("claude.ai");
  await expect(guide).toHaveAttribute("href", /agent-setup\.md#claudeai-/);
});

test("メッセージを送ると、相手に届いて配送状況に残る", async ({
  page,
  hab,
  open,
}) => {
  await open(hab.configPath, { operator: true });
  await expect(page.getByText("送信名義　" + hab.mailbox)).toBeVisible();
  const send = page.getByRole("button", { name: "送信", exact: true });
  await expect(send).toBeDisabled();

  await page.getByLabel("宛先", { exact: true }).selectOption(hab.recipient);
  await page.getByLabel("本文", { exact: true }).fill("画面からの送信です");
  await send.click();
  await expect(
    page.getByText("メッセージを HAB が受け付けました。"),
  ).toBeVisible();
  await expect(page.getByLabel("本文", { exact: true })).toHaveValue("");
  await expect(deliveries(page)).toHaveCount(1);
  await expect(deliveries(page)).toContainText("受付済み");

  const { messages } = await hab.call("recipient", "hab_inbox");
  expect(messages.map(({ from, text }) => [from, text])).toEqual([
    [hab.mailbox, "画面からの送信です"],
  ]);

  await page
    .getByRole("button", { name: hab.recipient + "の状況を確認" })
    .click();
  await expect(deliveries(page)).toContainText("相手側の保存を確認");
});

test("受信箱のメッセージを読んで、返信できる", async ({ page, hab, open }) => {
  const sent = await hab.call("recipient", "hab_send", {
    to: hab.mailbox,
    text: "<b>確認</b>をお願いします",
  });
  await open(hab.configPath, { operator: true });
  await page.getByRole("button", { name: "受信箱を開く" }).click();
  const inbox = page.getByRole("region", { name: "受信箱" });
  await expect(inbox.getByRole("listitem")).toHaveCount(1);
  // The body is another agent's data, so it is shown as plain text.
  await expect(inbox.getByText("<b>確認</b>をお願いします")).toBeVisible();

  await inbox.getByRole("button", { name: "返信" }).click();
  const dialog = page.getByRole("dialog", { name: "返信" });
  await expect(dialog).toContainText("宛先　" + hab.recipient);
  await dialog.getByLabel("返信本文").fill("確認しました");
  await dialog.getByRole("button", { name: "返信を送信" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("返信を HAB が受け付けました。")).toBeVisible();

  const { messages } = await hab.call("recipient", "hab_inbox");
  expect(messages.map((m) => [m.text, m.in_reply_to])).toEqual([
    ["確認しました", sent.message_id],
  ]);
});

test("試験メッセージは、試験用の名義で届く", async ({ page, hab, open }) => {
  await open(hab.configPath, { operator: true });
  await page.getByLabel("宛先", { exact: true }).selectOption(hab.recipient);
  await page.getByRole("button", { name: "試験メッセージを送る" }).click();
  const dialog = page.getByRole("dialog", { name: "試験メッセージ" });
  await expect(dialog).toContainText("送信名義　" + hab.ping);
  await dialog.getByRole("button", { name: "試験送信" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText("試験メッセージを HAB が受け付けました。"),
  ).toBeVisible();

  const { messages } = await hab.call("recipient", "hab_inbox");
  expect(messages.map(({ from }) => from)).toEqual([hab.ping]);
});

test("HAB が止まっていても、起動し直して同じ送信を再試行できる", async ({
  page,
  hab,
  cleanup,
  expectedFailures,
  open,
}) => {
  await open(hab.configPath, { operator: true });
  const text = page.getByLabel("本文", { exact: true });
  await page.getByLabel("宛先", { exact: true }).selectOption(hab.recipient);
  await text.fill("止まっている間の送信です");
  await hab.host.close();
  expectedFailures.add("/api/mail/send");
  await page.getByRole("button", { name: "送信", exact: true }).click();
  await expect(
    page.getByText("HAB の起動状態を確認してください。"),
  ).toBeVisible();
  await expect(text).toHaveValue("止まっている間の送信です");

  expectedFailures.clear();
  const host = await startHost(hab.configPath);
  cleanup.after(() => host.close());
  await page.getByRole("button", { name: "同じ送信を再試行" }).click();
  await expect(
    page.getByText("メッセージを HAB が受け付けました。"),
  ).toBeVisible();
  const { messages } = await hab.call("recipient", "hab_inbox");
  expect(messages.map((message) => message.text)).toEqual([
    "止まっている間の送信です",
  ]);
});

test("再読み込みすると、起動用ファイルから開き直すよう案内する", async ({
  page,
  hab,
  open,
}) => {
  await open(hab.configPath, { operator: true });
  await expect(rows(page)).toHaveCount(3);
  await page.reload();
  await expect(
    page.getByText(
      "起動時に案内されたファイルからダッシュボードを開き直してください。",
    ),
  ).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "メッセージ" })).toBeHidden();
});
