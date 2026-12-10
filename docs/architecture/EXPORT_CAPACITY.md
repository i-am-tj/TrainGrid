# Export capacity (REC-11)

[HLD_REVIEW.md](HLD_REVIEW.md) REC-11 says to change the member download only on a trigger: a realistic fixture that
misses an agreed objective or approaches a verified platform limit (R03, H08). No objective has been agreed for the
download. This records the platform limits, what a realistic long history measures against them, and why nothing
changed.

## The platform's limits

From Vercel's documentation, read 9 December 2026:

| Limit | Value | Source |
| --- | --- | --- |
| Response body | 4.5 MB, "except for streamed responses". Over it, the function fails with `500 FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`. | [Functions limitations](https://vercel.com/docs/functions/limitations), [the error](https://vercel.com/docs/errors/FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE) |
| Memory (Hobby) | 2 GB, default and maximum | [Functions limitations](https://vercel.com/docs/functions/limitations) |
| Duration (Hobby, Fluid compute) | 300 s, default and maximum, including sending a streamed response | [Functions limitations](https://vercel.com/docs/functions/limitations) |

The documentation doesn't say what counts as a streamed response. In particular, it doesn't say whether a Next.js
route handler that returns its body as one string counts.

## The fixture

`seedLongHistory` (`e2e/local-supabase.ts`) gives a member the bundled program for a number of weeks. Each week has
five training days, and each day is a main session plus its warm-up: Upper A, Lower A, Tempo / Threshold, Upper B
and Lower B. Every exercise of the bundled routine is copied into the session and logged at four sets. Two years of
it is 1,040 finished workouts.

## What it measured

`e2e/export-size.spec.ts`, local Supabase, 9 December 2026 (raw output in
[audit-evidence/rec-11](../audit-evidence/rec-11/)):

| Server | Workouts | Download | Time | How it was sent |
| --- | --- | --- | --- | --- |
| `next dev` | 1,040 | 6,820,019 bytes | 1,058 ms | chunked, no `Content-Length` |
| `next start` (production build) | 1,040 | 6,820,309 bytes | 510 ms | chunked, no `Content-Length` |

The sizes differ by a few bytes because each run seeds its own ids and times.

- **Size.** About 6.6 kB per finished workout. That passes 4.5 MB at about 690 workouts, roughly 1.3 years of that
  week. A realistic member gets past the size limit.
- **Sent as a stream already.** Next.js writes the route handler's string body to the response as a stream: chunked,
  with no declared size. This holds with compression off (`Accept-Encoding: identity`), as the function answers on
  the platform, where Next's own gzip isn't used. Writing the body as an explicit `ReadableStream` was prototyped
  (identical bytes) and was identical on the wire, so it gave nothing to measure and was not kept.
- **Memory and time.** The response is one string of about 6.8 MB (up to twice that in memory), against 2 GB. The
  download took 0.5–1.1 s, against 300 s.
- **Complete and unchanged.** All 1,040 sessions and workout logs are in the file, `complete` is true, and the
  file is the same pretty-printed JSON it always was.

So no trigger is established, and nothing changed. The test stays, so a change that buffers the download into
one sized body, drops records or changes its format fails it.

## Still to check

Whether Vercel counts this response as streamed can only be seen on a deployment: a member with more than 4.5 MB of
data, downloading from Production or from a Preview connected to its own hosted project (Preview has no Supabase
configuration). This is the owner's check, with synthetic data only.

- If the download succeeds, close the question here.
- If it fails with `FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`, the trigger has fired. The smallest change is to write the
  same bytes as an explicit stream: open the top-level object and lists, and write each record whole with
  `JSON.stringify(record, null, 2)`, re-indented. Encode about 64 KiB at a time, only as the reader pulls, and stop
  when the reader cancels. Keep reading all the data first, so a failed read still fails the download before a
  byte is sent and `complete` stays true to the file. Dropping the indentation instead would save about half the
  bytes but changes the file, and only moves the limit.

A point-in-time copy (a database snapshot) or an asynchronous export job is not justified by any of this. Each would
need a defined product guarantee first, and a job adds a new store of private data (H08).
