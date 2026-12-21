import { test } from "node:test";
import assert from "node:assert/strict";
import { shippedEmail } from "../lib/email";

const order = { id: "o1", ref: "FX-1042", customer_name: "Nur Aisyah binti Ali", tracking_number: "ER123456789MY", courier: "Pos Laju",
  shipped_at: "2026-12-21T04:00:00Z", address: "12 Jalan Mawar\n40000 Shah Alam", items: [{ title: "KACAU: Movie Tie-In", quantity: 2 }, { title: "JELIK", quantity: 1 }] };

test("shipped email has the order, courier, tracking number and items", () => {
  process.env.SITE_URL = "https://fixihub.seladevs.my/";
  const m = shippedEmail(order);
  assert.equal(m.subject, "Your order FX-1042 has shipped");
  for (const part of ["Hi Nur Aisyah binti Ali,", "ER123456789MY", "Pos Laju", "2 × KACAU: Movie Tie-In", "1 × JELIK", "https://fixihub.seladevs.my/orders"]) assert.ok(m.text.includes(part), part);
  assert.ok(m.html.includes("ER123456789MY") && m.html.includes('href="https://fixihub.seladevs.my/orders"'));
});

test("shipped email escapes customer text and handles a missing courier", () => {
  const m = shippedEmail({ ...order, customer_name: "<b>Eve</b>", courier: "Other", items: [{ title: "A & B <script>", quantity: 1 }] });
  assert.ok(!m.html.includes("<script>") && m.html.includes("A &amp; B &lt;script&gt;"));
  assert.ok(m.html.includes("&lt;b&gt;Eve&lt;/b&gt;"));
  assert.ok(m.text.includes("with our courier") && !m.text.includes("Courier: Other"));
});
