import "server-only";

import { cookies } from "next/headers";
import { TIME_ZONE_COOKIE, decodeTimeZoneCookie, resolveTimeZone, todayIn, type MemberToday } from "./time-zone";

/** The viewer's validated IANA time zone (see lib/time-zone.ts). */
export async function getRequestTimeZone(): Promise<string> {
  const jar = await cookies();
  return resolveTimeZone(decodeTimeZoneCookie(jar.get(TIME_ZONE_COOKIE)?.value), process.env.TRAINGRID_DEFAULT_TIME_ZONE);
}

/** Today for the current request, in the member's time zone. */
export async function getRequestToday(now: Date = new Date()): Promise<MemberToday> {
  return todayIn(await getRequestTimeZone(), now);
}
