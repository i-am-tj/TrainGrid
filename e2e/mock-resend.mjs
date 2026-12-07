// A stand-in for Resend's POST /emails, for E2E tests only.
//
// The app is pointed at it with RESEND_API_URL=http://127.0.0.1:3011 (the app
// only accepts the real API or a localhost URL there). It never sends mail.
//
//   POST /emails     recipient containing "fail"  → 503
//                    recipient containing "busy"  → 429
//                    recipient containing "lost"  → sends, then drops the connection
//                                                   without answering, the first time
//                                                   for each idempotency key (REC-08)
//                    anything else                → 200 { id }
//                    The same Idempotency-Key again returns the first answer and
//                    sends nothing new, as Resend does for 24 hours.
//   GET  /__sent     every request received, newest last (for assertions)
//   GET  /__delivered every email actually "sent", newest last
//   GET  /           health check for Playwright's webServer
import { createServer } from "node:http";

const port = Number(process.env.MOCK_RESEND_PORT ?? 3011);
const sent = [];
const delivered = [];
/** Idempotency key → the first answer given for it. */
const answers = new Map();

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/__sent") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(sent));
  }
  if (req.method === "GET" && req.url === "/__delivered") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(delivered));
  }
  if (req.method === "POST" && req.url === "/emails") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const to = String(body.to?.[0] ?? "");
    sent.push({
      to,
      from: body.from,
      replyTo: body.reply_to ?? null,
      subject: body.subject,
      html: body.html,
      text: body.text,
      idempotencyKey: req.headers["idempotency-key"] ?? null,
      authorization: req.headers.authorization ? "present" : "missing",
    });
    if (to.includes("fail")) {
      res.writeHead(503, { "content-type": "application/json" });
      return res.end(JSON.stringify({ message: "mock provider outage: internal details" }));
    }
    if (to.includes("busy")) {
      res.writeHead(429, { "content-type": "application/json" });
      return res.end(JSON.stringify({ message: "rate limited" }));
    }
    const key = req.headers["idempotency-key"] ?? null;
    if (key && answers.has(key)) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(answers.get(key)));
    }
    delivered.push({ to, idempotencyKey: key });
    const answer = { id: `mock_${sent.length}` };
    if (key) answers.set(key, answer);
    // Sent, but the answer never reaches TrainGrid.
    if (to.includes("lost")) return req.socket.destroy();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(answer));
  }
  res.writeHead(req.url === "/" ? 200 : 404);
  res.end("ok");
}).listen(port, "127.0.0.1");
